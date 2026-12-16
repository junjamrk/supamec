export type CardType = 'ready' | 'choose' | 'ask' | 'report';
export type CardChannel = 'interrupt' | 'decide' | 'digest' | 'silent';
export type CardState = 'open' | 'done' | 'collapsed';

export type JobScenario =
  | 's1_reply'
  | 's2_soc'
  | 's3_meego'
  | 's4_meeting'
  | 's5_spec'
  | 's6_steward'
  | 'twin_task';
export type JobState =
  | 'queued'
  | 'running'
  | 'awaiting_decision'
  | 'waiting_reply'
  | 'done'
  | 'reported'
  | 'cancelled';

export type DecisionVia = 'mac' | 'web' | 'feishu' | 'grant';
export type LedgerOutcome = 'ok' | 'failed' | 'unknown' | 'undone' | 'partial_undone';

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
  | 'memory.update'
  | 'grant.offer'
  | 'task.dispatch'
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
  url?: string;
}

export interface DeliverableSpec {
  service_id: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_branch: string;
  head_sha: string;
  base_sha: string;
  reviewed_tree_sha?: string;
  diff_stat: { files: number; insertions: number; deletions: number };
  diff: string;
  pr_title: string;
  pr_body: string;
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
  chat_name?: string;
  display_title?: string;
  message_id?: string;
  source_msg_ts?: number;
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
  candidate_sha?: string;
  base_sha?: string;
  service_id?: string;
  meego_url?: string;
  meego_id?: string;
  meego_status?: string;
  alert_fp?: string;
  alert_service?: string;
  soc_rule?: string;
  alert_recovered?: boolean;
  episode_gen?: number;
  recovery_gen?: number;
  recovered_at?: number;
  merged_hits?: number;
  would_interrupt?: boolean;
  calibration_pending?: boolean;
  review_judgments?: string[];
  questions?: GrillQuestion[];
  grill_round?: number;
  spec_markdown?: string;
  spec_stage?: 'grill' | 'spec_review' | 'implementing' | 'pr_ready';
  deliverables?: DeliverableSpec[];
  dispatch_plan_file?: string;
  dispatch_plan_sha?: string;
  resume_after_bind?: {
    job_id: string;
    scenario: JobScenario;
    payload: Record<string, unknown>;
  };
  meeting_id?: string;
  meeting_chat_id?: string;
  meeting_vc_id?: string;
  meeting_cal_event_id?: string;
  meeting_minute_token?: string;
  reconciled_from_minutes?: boolean;
  open_url?: string;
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
    expected_assignee?: string;
    alert_fp?: string;
    episode_gen?: number;
    worktree_path?: string;
    repo_path?: string;
    branch?: string;
    base_branch?: string;
    main_head_sha?: string;
    candidate_sha?: string;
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
  payload?: Record<string, unknown> | null;
  recovered_at?: number | null;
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
  id?: string;
  op: OpType;
  params: Record<string, unknown>;
  receipt: Record<string, unknown>;
  undone?: boolean;
  undone_at?: number;
  irreversible?: boolean;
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
  target_user?: string | null;
  thread_id?: string | null;
  sent_at?: number | null;
  claim_job_id?: string | null;
  claim_reply_msg_id?: string | null;
  claimed_at?: number | null;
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
  can_notify?: boolean;
  updated_at: number;
}

export interface MeetingRecord {
  id: string;
  cal_event: string | null;
  started_at: number;
  ended_at: number | null;
  dir: string;
  whispers: number;
  chat_id?: string | null;
  vc_meeting_id?: string | null;
  minute_token?: string | null;
  active_at?: number | null;
  partial_capture?: boolean;
}

export type WhisperKind =
  | 'conflict'
  | 'gap'
  | 'owner'
  | 'mentioned'
  | 'fact_check'
  | 'stance'
  | 'qa_reply';

export type WhisperIcon = '⚡' | '❓' | '👤' | '🎯' | '🧭' | '💬';

export interface WhisperEntry {
  id?: number;
  meeting_id: string;
  kind: WhisperKind;
  icon: WhisperIcon;
  text: string;
  source_quote?: string;
  talking_points?: string[];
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
  payload_sha?: string;
  edits?: {
    draft?: string;
    spec_markdown?: string;
    answers?: Record<string, string>;
    [key: string]: unknown;
  };
  via?: DecisionVia;
}

export interface ExecuteResponse {
  ok: boolean;
  deduped?: boolean;
  superseded?: boolean;
  collapsed?: boolean;
  collapse_reason?: string;
  ledger_id: string;
  outcome: LedgerOutcome;
  receipt: Record<string, unknown>;
  card?: Card;
  error?: string;
}

export interface ReadCapabilityCheck {
  ok: boolean;
  detail: string;
  checked_at: number;
}

export interface ReadCapabilityProbe {
  feishu_read: ReadCapabilityCheck;
  bytedcli_read: ReadCapabilityCheck;
}

export interface JobOrigin {
  via: 'web' | 'mac' | 'feishu' | 'routine';
  chat_id?: string;
  reply_to?: string;
}

export interface TwinMemoryUndoEntry {
  file: string;
  summary: string;
  ledger_id: string;
}

export interface TwinChatMessage {
  id: string;
  session_key: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  via: 'web' | 'mac' | 'feishu' | 'routine';
  card_keys?: string[];
  job_ids?: string[];
  memory_updates?: string[];
  memory_undo_entries?: TwinMemoryUndoEntry[];
  quick_replies?: string[];
  created_at: number;
}

export type SessionKind = 'chief' | 'topic' | 'lark' | 'meeting' | 'codex';
export type AttentionState =
  | 'needs_you'
  | 'auto_scheduled'
  | 'investigating'
  | 'ghost_draft'
  | 'auto_handled'
  | 'watching'
  | 'muted';

export type DelegationMode = 'observe' | 'approve' | 'delayed_auto' | 'full_auto';
export type AdaptiveReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface ActiveLaneStatus {
  session_key: string;
  session_title: string;
  turn_id: string;
  step_label: string;
  effort: AdaptiveReasoningEffort;
  started_at: number;
  updated_at: number;
}

export interface SessionSummary {
  session_key: string;
  kind: SessionKind;
  subkind: string;
  title: string;
  subtitle?: string;
  avatar_text?: string;
  pinned_rank: number;
  hidden?: boolean;
  attention_state: AttentionState;
  delegation_mode: DelegationMode;
  unread_count: number;
  open_matter_count: number;
  countdown_ends_at?: number | null;
  active_lane?: ActiveLaneStatus | null;
  last_message_preview: string;
  last_message_sender?: string;
  last_activity_at: number;
  external_url?: string | null;
  metadata: Record<string, unknown>;
}

export type SessionMessageRole =
  | 'peer'
  | 'me'
  | 'ghost_annotation'
  | 'whisper_user'
  | 'whisper_twin'
  | 'chief_briefing'
  | 'chief_user'
  | 'chief_twin'
  | 'topic_user'
  | 'topic_twin'
  | 'system_whisper'
  | 'meeting_turn'
  | 'meeting_insight'
  | 'meeting_summary'
  | 'codex_user'
  | 'codex_twin';

export interface A2UIEntityChip {
  kind:
    | 'person'
    | 'feishu_context'
    | 'doc'
    | 'meego'
    | 'mr'
    | 'code'
    | 'url'
    | 'watcher'
    | 'knowledge_node';
  label: string;
  avatar_url?: string;
  chat_id?: string;
  message_id?: string;
  url?: string;
  file_path?: string;
  line?: number;
  node_id?: string;
  watcher_id?: string;
  source_id?: string;
}

export type A2UICommandKind =
  | 'approve_matter'
  | 'execute_option'
  | 'undo_ledger'
  | 'open_feishu_context'
  | 'open_url'
  | 'open_session'
  | 'spawn_topic_session'
  | 'spawn_codex_worktree'
  | 'tune_autonomy'
  | 'manage_watcher'
  | 'open_knowledge_node'
  | 'send_prompt';

export interface A2UIActionButton {
  id: string;
  label: string;
  variant: 'primary' | 'secondary' | 'ghost' | 'danger';
  icon?: string;
  state?: 'idle' | 'loading' | 'done' | 'disabled';
  command: {
    kind: A2UICommandKind;
    payload: Record<string, unknown>;
  };
}

export interface A2UICardBlock {
  card_kind:
    | 'receipt'
    | 'decision'
    | 'watcher_created'
    | 'watcher_triggered'
    | 'knowledge_ingested'
    | 'connector_added'
    | 'insight';
  badge_label?: string;
  headline: string;
  draft_text?: string;
  bullets?: string[];
  entities?: A2UIEntityChip[];
  actions?: A2UIActionButton[];
  source_preview?: {
    channel_title: string;
    chat_id?: string;
    sender_name?: string;
    sender_avatar?: string;
    snippet: string;
  };
  tree_preview?: Array<{
    node_id: string;
    title: string;
    summary: string;
    anchor_label?: string;
    source_id?: string;
  }>;
}

export interface UnpackedContextCard {
  kind:
    | 'doc'
    | 'wiki'
    | 'sheet'
    | 'base'
    | 'merge_forward'
    | 'calendar'
    | 'quote'
    | 'codebase_mr'
    | 'repo_context';
  title: string;
  summary: string;
  url?: string;
  conflict?: string;
  items?: string[];
}

export interface SessionMessageRichMeta {
  ghost_sent?: boolean;
  ledger_id?: string;
  can_undo?: boolean;
  undone?: boolean;
  matter_id?: string;
  matter_ids?: string[];
  briefing_trigger?: 'return_from_idle' | 'meeting_ended' | 'routine' | 'manual' | string;
  away_minutes?: number;
  unpacked?: UnpackedContextCard[];
  reactions?: string[];
  turn_id?: string;
  trace_summary?: string;
  memory_ledger_id?: string;
  memory_summary?: string;
  track?: 'them' | 'me';
  advisor_kind?: 'fact_check' | 'stance' | 'mentioned' | 'qa_reply' | 'conflict' | 'gap' | 'owner';
  whisper_id?: number;
  bookmarked?: boolean;
  source_quote?: string;
  talking_points?: string[];
  diff_stat?: { files: number; insertions: number; deletions: number };
  diff?: string;
  a2ui?: A2UICardBlock;
  entities?: A2UIEntityChip[];
  watcher_id?: string;
  source_id?: string;
  connector_id?: string;
  origin_chat_id?: string;
  /** v7.0: Chat-First Agent Partner bubble metadata */
  suggested_steps?: Array<{ kind: TaskStepKind; title: string; detail?: string; repo?: string }>;
  suggested_reply?: string;
  memory_citations?: Array<{ source_id: string; title: string }>;
  trace_steps?: Array<{ kind: string; title: string; command?: string; duration_ms?: number | null }>;
  worktree_session_key?: string;
  partner_mode?: boolean;
  /** v8.0: Downloaded Feishu image attachments passed as multimodal `localImage` to Codex */
  image_keys?: string[];
  local_images?: string[];
  [key: string]: unknown;
}

export interface SessionMessage {
  id: string;
  session_key: string;
  ext_id: string;
  role: SessionMessageRole;
  sender_id?: string;
  sender_name?: string;
  reply_to_ext_id?: string | null;
  content: string;
  rich_meta: SessionMessageRichMeta;
  created_at: number;
}

export type MatterCategory = 'fact' | 'schedule' | 'stance' | 'commitment' | 'sensitive';
export type MatterStatus =
  | 'investigating'
  | 'pending_approval'
  | 'delayed_countdown'
  | 'executing'
  | 'sent'
  | 'intercepted'
  | 'dismissed'
  | 'undone'
  | 'failed';

export type MatterKind =
  | 'reply'
  | 'send'
  | 'calendar'
  | 'doc_comment'
  | 'codex_worktree'
  | 'investigation'
  | 'git_pr'
  | 'meeting_followup';

export interface MatterChainNode {
  session_key: string;
  label: string;
  kind: SessionKind | 'external';
  url?: string;
}

export interface MatterEvidence {
  source_type: 'lark_chat' | 'lark_doc' | 'lark_calendar' | 'bytedcli' | 'git' | 'codex' | 'browser';
  source_id?: string;
  source_session_key?: string;
  source_session_title?: string;
  is_restricted_source?: boolean;
  title: string;
  snippet: string;
  url?: string;
}

export type MatterPlanStepKind =
  | 'reply'
  | 'followup_send'
  | 'create_watcher'
  | 'investigate_worktree'
  | 'create_todo'
  | 'remember';

export interface MatterPlanStep {
  id: string;
  kind: MatterPlanStepKind;
  label: string;
  detail?: string;
  default_checked: boolean;
  status?: 'pending' | 'executed' | 'skipped' | 'failed';
  result_note?: string;
  params?: Record<string, unknown>;
}

export interface DelegationRuleInput {
  id?: string;
  scope_type: 'global' | 'session' | 'person' | 'category';
  scope_target: string;
  category?: MatterCategory | null;
  mode: DelegationMode;
  delay_seconds?: number;
  label?: string;
  note?: string;
  enabled?: boolean;
}

export interface DelegationRule {
  id: string;
  scope_type: 'global' | 'session' | 'person' | 'category';
  scope_target: string;
  category?: MatterCategory | null;
  mode: DelegationMode;
  delay_seconds: number;
  label: string;
  note?: string;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export interface GlobalPauseState {
  paused: boolean;
  until: number | null;
}

export interface MatterScopeChip {
  id: string;
  label: string;
  rule: {
    scope_type: 'session' | 'person' | 'category';
    scope_target: string;
    category?: MatterCategory;
    mode: DelegationMode;
    delay_seconds?: number;
  };
}

export type MatterActionMode = 'investigate' | 'reply' | 'investigated';

export type TaskStage = 'investigating' | 'working' | 'waiting' | 'resolved';

export type TaskStepKind = 'investigate' | 'worktree_fix' | 'feishu_reply' | 'manual';

export type TaskStepStatus = 'todo' | 'running' | 'done' | 'failed';

/**
 * 2-tier Autonomy / Autopilot mode:
 * - `default`: Requires user confirmation before external sends / deploys (like before).
 * - `auto`: AI autonomously investigates, fixes code in isolated worktree, builds SCM & deploys PPE,
 *           auto-asks & resumes on non-sensitive blockers; ALWAYS asks user on sensitive/redline items (prod/money/approval/boss).
 */
export type AutopilotMode = 'default' | 'auto';

export interface AutopilotBlocker {
  kind: 'missing_permission' | 'missing_info' | 'prod_approval' | 'manual_decision';
  summary: string;
  target_person?: string | null;
  target_chat_id?: string | null;
  requested_at?: number | null;
  auto_requested?: boolean;
  resume_instruction?: string | null;
}

export interface AutopilotTimelineEntry {
  at: number;
  kind: 'vision' | 'investigate' | 'code_fix' | 'build_ppe' | 'ask_help' | 'relay_resume' | 'notify' | 'blocked';
  label: string;
  detail?: string;
}

export interface TaskChecklistStep {
  id: string;
  kind: TaskStepKind;
  title: string;
  detail?: string;
  status: TaskStepStatus;
  repo?: string;
  worktree_session_key?: string;
  result_summary?: string;
  updated_at: number;
}

export interface MatterInvestigationFinding {
  title: string;
  detail: string;
  file_path?: string;
  lines?: string;
}

export interface MatterInvestigationReport {
  summary: string;
  root_cause: string;
  findings: MatterInvestigationFinding[];
  next_steps: string[];
  suggested_reply?: string;
  repos_checked: string[];
  completed_at: number;
  turn_id?: string | null;
  worktree_session_key?: string | null;
}

export interface Matter {
  id: string;
  origin_session_key: string;
  origin_title: string;
  anchor_msg_id?: string | null;
  sender_id?: string | null;
  sender_name?: string | null;
  is_vip?: boolean;
  kind: MatterKind;
  category: MatterCategory;
  priority: 'interrupt' | 'briefing' | 'silent_ledger';
  status: MatterStatus;
  delegation_tier_applied: DelegationMode;
  redline_reasons: string[];
  countdown_ends_at: number | null;
  title: string;
  judgment: string;
  confidence: number;
  draft_text: string;
  original_draft_text: string;
  evidence: MatterEvidence[];
  follow_up_plan?: MatterPlanStep[];
  excluded_memory_ids?: string[];
  recommended_action?: MatterActionMode;
  investigation_goal?: string | null;
  investigation_repos?: string[];
  investigation_report?: MatterInvestigationReport | null;
  /** v7.0: Promoted to a persistent Problem-Solving Task (`🎯 任务中`, never auto-dismissed on Feishu reply!). */
  is_task?: boolean;
  /** v7.0: Independent task lifecycle stage (`investigating` | `working` | `waiting` | `resolved`). */
  task_stage?: TaskStage | null;
  /** v7.0: Executable action checklist inside this task. */
  task_steps?: TaskChecklistStep[];
  /** v7.0: Count of unread Feishu group/DM updates folded into this active task. */
  task_unread_count?: number;
  /** v7.0: Optional exported external Feishu Task ID / URL (manual on-demand only). */
  external_task_id?: string | null;
  external_task_url?: string | null;
  /** v8.0: Per-task 3-tier Autopilot override (`null` = inherit global mode). */
  autopilot_mode?: AutopilotMode | null;
  /** v8.0: Active blocker or external relay wait state. */
  autopilot_blocker?: AutopilotBlocker | null;
  /** v8.0: Autonomous engineering progress timeline (replaces manual todo spam!). */
  autopilot_timeline?: AutopilotTimelineEntry[];
  /** v8.0: Discovered PPE lane / environment name (e.g. `ppe_26_annual_rank_activity`). */
  ppe_env?: string | null;
  chain: MatterChainNode[];
  scope_Dynamic_chips: MatterScopeChip[];
  ops: ExecutionOp[];
  payload_sha: string;
  ledger_id: string | null;
  can_undo: boolean;
  seen_in_origin_at: number | null;
  seen_in_chief_at: number | null;
  resolved_via: string | null;
  turn_id: string | null;
  feishu_msg_id?: string | null;
  updated_at: number;
  created_at: number;
}

export type TraceEventKind =
  | 'turn_start'
  | 'preliminary_judgment'
  | 'reasoning_delta'
  | 'tool_start'
  | 'tool_output'
  | 'tool_end'
  | 'draft_delta'
  | 'steered'
  | 'turn_end'
  | 'error';

export interface TraceEvent {
  id?: number;
  turn_id: string;
  session_key: string;
  matter_id?: string | null;
  seq: number;
  kind: TraceEventKind;
  title?: string;
  content?: string;
  tool_name?: string;
  command?: string;
  exit_code?: number | null;
  duration_ms?: number | null;
  confidence?: number | null;
  created_at: number;
}

export interface CodexThreadSummary {
  thread_id: string;
  session_key: string;
  title: string;
  preview: string;
  cwd: string;
  branch?: string;
  model?: string;
  source?: string;
  updated_at: number;
  created_at: number;
  turn_count?: number;
}

export interface GitRepoPulseItem {
  service_id: string;
  name: string;
  repo_path: string;
  branch: string;
  dirty_files: number;
  diff_stat: string;
  recent_commits: Array<{ sha: string; message: string; at?: string }>;
  test_cmd: string;
  focused_test_cmd: string;
  lint_cmd?: string;
}

export interface BytedPulseItem {
  kind: 'mr' | 'review' | 'bits' | 'oncall' | 'other';
  id: string;
  title: string;
  status?: string;
  repo?: string;
  url?: string;
  updated_at?: string;
}

export interface BrowserDocPulseItem {
  url: string;
  title: string;
  domain: string;
  visit_count: number;
  last_visited_at: number;
  browser: 'chrome' | 'arc' | 'edge' | 'custom';
}

export interface EngineeringPulseSnapshot {
  codexThreads: CodexThreadSummary[];
  gitReposActivity: GitRepoPulseItem[];
  bytedActivity: BytedPulseItem[];
  whitelistedBrowserDocs: BrowserDocPulseItem[];
  codingSoulSummary: string[];
  todayNarrative: string;
  updated_at: number;
  degraded_sources?: string[];
}

export interface GhostLarkCapabilities {
  lark_user: { ok: boolean; detail: string };
  lark_bot: { ok: boolean; detail: string };
  bytedcli: { ok: boolean; detail: string };
  codex_runtime: { ok: boolean; mode: 'app_server' | 'exec_fallback' | 'mock'; detail: string };
}

export interface ChannelRingMessage {
  id?: number;
  channel_key: string;
  ext_id: string;
  sender_id?: string | null;
  sender_name?: string | null;
  sender_type?: string | null;
  content: string;
  is_self: boolean;
  is_at_me: boolean;
  reply_to_ext_id?: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
}

export type PlatformConnectorKind =
  | 'feishu_im'
  | 'meego_mine'
  | 'codebase_mrs'
  | 'bits_mrs'
  | 'lark_oncall'
  | 'custom_cli';

export interface PlatformConnector {
  id: string;
  kind: PlatformConnectorKind;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  cursor_value: string;
  base_interval_s: number;
  current_interval_s: number;
  consecutive_empty: number;
  last_polled_at: number | null;
  last_hit_at: number | null;
  next_poll_at: number;
  last_error: string | null;
  route_session_key: string;
  created_at: number;
  updated_at: number;
}

export type LiveWatcherOrigin = 'user_explicit' | 'auto_sniffed' | 'agent_followup';
export type LiveWatcherSourceKind = 'feishu' | 'meego' | 'codebase' | 'bits' | 'any';
export type LiveWatcherAction = 'notify' | 'propose_reply' | 'auto_reply' | 'run_prompt';
export type LiveWatcherStatus = 'active' | 'paused' | 'triggered' | 'expired' | 'cancelled';
export type LiveWatcherStage = 'waiting' | 'investigating' | 'needs_you' | 'done';

export interface LiveWatcher {
  id: string;
  title: string;
  origin: LiveWatcherOrigin;
  source_kind: LiveWatcherSourceKind;
  target_chat_id?: string | null;
  target_sender_id?: string | null;
  target_sender_name?: string | null;
  match_keywords: string[];
  condition_desc: string;
  on_match_action: LiveWatcherAction;
  action_prompt?: string | null;
  route_session_key: string;
  status: LiveWatcherStatus;
  stage?: LiveWatcherStage;
  progress_note?: string | null;
  matter_id?: string | null;
  deadline_at?: number | null;
  triggered_at?: number | null;
  trigger_summary?: string | null;
  created_at: number;
  updated_at: number;
}

export type AutonomyDirection = 'ask_first' | 'auto_handle';
export type AutonomyPreset = 'ask_all' | 'balanced' | 'proactive';

export interface AutonomyRule {
  id: string;
  direction: AutonomyDirection;
  scope_hint: string;
  target_chat_id?: string | null;
  target_sender_id?: string | null;
  target_sender_name?: string | null;
  category?: MatterCategory | null;
  keywords: string[];
  description: string;
  source: 'default' | 'a2ui_click' | 'chat_instruction' | 'manual_edit';
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export interface AutonomyState {
  paused: boolean;
  paused_until: number | null;
  preset?: AutonomyPreset;
  rules: AutonomyRule[];
  markdown: string;
}

export type KnowledgeSourceKind =
  | 'feishu_doc'
  | 'feishu_wiki'
  | 'feishu_base'
  | 'codebase_repo_or_mr'
  | 'github'
  | 'local_code'
  | 'web_url'
  | 'raw_snippet';

export type KnowledgeOriginMode =
  | 'manual'
  | 'auto_doc'
  | 'auto_repo'
  | 'auto_meeting'
  | 'auto_browser'
  | 'auto_conversation';

export type KnowledgeCategory = 'project' | 'doc' | 'me';
export type KnowledgeScope = 'work' | 'personal';
export type KnowledgeTrustTier =
  | 'user_confirmed'
  | 'operator_curated'
  | 'tool_observed'
  | 'agent_written'
  | 'unknown'
  | 'external_untrusted';

export interface KnowledgeFact {
  id: string;
  source_id: string;
  fact_key: string;
  fact_text: string;
  valid_from: number;
  expired_at: number | null;
  superseded_by: string | null;
  trust_tier: KnowledgeTrustTier;
  created_at: number;
}

export interface RepoCandidate {
  id: string;
  name: string;
  repo_path: string;
  remote_url: string | null;
  branch: string;
  suggested_scope: KnowledgeScope;
  included_files: number;
  excluded_files: number;
  unsupported_files: number;
  status: 'discovered' | 'learning' | 'learned' | 'ignored';
  source_id?: string | null;
  last_learned_at?: number | null;
}

export interface KnowledgeProgressEvent {
  job_id: string;
  target_id: string;
  title: string;
  stage: 'scanning' | 'indexing' | 'distilling' | 'linking' | 'done' | 'error';
  percent: number;
  detail: string;
  files_done?: number;
  files_total?: number;
  source_id?: string;
  updated_at: number;
}

export interface KnowledgeAnchor {
  url?: string;
  file_path?: string;
  start_line?: number;
  end_line?: number;
  section?: string;
}

export interface PageIndexNode {
  node_id: string;
  source_id?: string;
  parent_node_id?: string | null;
  title: string;
  summary: string;
  anchor: KnowledgeAnchor;
  keywords?: string[];
  order_index?: number;
  children: PageIndexNode[];
}

export interface KnowledgeSource {
  id: string;
  slug: string;
  title: string;
  source_kind: KnowledgeSourceKind;
  origin_input: string;
  origin_url?: string | null;
  local_path?: string | null;
  summary: string;
  tags: string[];
  wiki_links: string[];
  source_file_path: string;
  tree_file_path: string;
  wiki_file_path: string;
  node_count: number;
  ingested_via: 'codex_skill' | 'deterministic_parser';
  origin_mode?: KnowledgeOriginMode;
  category?: KnowledgeCategory;
  scope?: KnowledgeScope;
  trust_tier?: KnowledgeTrustTier;
  citation_count?: number;
  last_cited_at?: number | null;
  content_hash?: string;
  created_at: number;
  updated_at: number;
}

export interface KnowledgeSummary {
  sourceCount: number;
  nodeCount: number;
  recentSources: KnowledgeSource[];
  indexMarkdown?: string;
  autoLearnUsedToday?: number;
  autoLearnDailyLimit?: number;
  ignoredPatterns?: string[];
}

export type RadarSignalDecision =
  | 'processing'
  | 'accepted'
  | 'filtered'
  | 'watcher_hit'
  | 'auto_handled'
  | 'knowledge_learned';

export interface RadarSignal {
  id?: number;
  source_kind: 'feishu' | 'meego' | 'codebase' | 'bits' | 'oncall' | 'meeting' | 'browser' | 'git' | 'system';
  channel_key?: string | null;
  chat_id?: string | null;
  ext_msg_id?: string | null;
  channel_title: string;
  sender_name?: string | null;
  preview: string;
  decision: RadarSignalDecision;
  reason_code: string;
  reason_human: string;
  related_session_key?: string | null;
  related_watcher_id?: string | null;
  related_matter_id?: string | null;
  related_source_id?: string | null;
  created_at: number;
}

export interface RadarStats {
  windowMinutes: number;
  processingCount?: number;
  acceptedCount: number;
  filteredCount: number;
  watcherHitCount: number;
  autoHandledCount: number;
  knowledgeLearnedCount: number;
  lastSignalAt: number | null;
}

export interface UserProfileTrait {
  id: string;
  section: 'style' | 'coding' | 'identity' | 'contacts';
  section_label: string;
  file: string;
  text: string;
  line_index: number;
}

export type BusEvent =
  | { type: 'card.upsert'; card: Card }
  | { type: 'card.state'; thread_key: string; state: CardState; reason?: string; outcome?: LedgerOutcome }
  | { type: 'whisper'; meeting_id: string; whisper: WhisperEntry }
  | { type: 'transcript'; meeting_id: string; entry: TranscriptEntry }
  | {
      type: 'badge';
      counts: {
        needs_you: number;
        fyi: number;
        interrupt: number;
        ear_alert: boolean;
        delayed_count?: number;
        active_lanes?: number;
        in_meeting?: boolean;
        meeting_paused?: boolean;
        global_paused?: boolean;
        active_meeting_id?: string | null;
        active_watchers?: number;
        knowledge_sources?: number;
      };
      needs_you?: number;
      delayed_count?: number;
      active_lanes?: number;
      in_meeting?: boolean;
      meeting_paused?: boolean;
      global_paused?: boolean;
      ear_alert?: boolean;
      active_meeting_id?: string | null;
      active_watchers?: number;
      knowledge_sources?: number;
    }
  | { type: 'handoff.chunk'; thread_key: string; chunk: string; done?: boolean }
  | { type: 'twin.message'; message: TwinChatMessage }
  | { type: 'twin.chunk'; session_key: string; message_id: string; chunk: string; done?: boolean }
  | { type: 'job.update'; job: JobRecord }
  | { type: 'v1.sync'; reason: string; needsYouCount: number }
  | { type: 'hud.hint'; meetingId: string; meetingTitle: string; speakerName: string; whisperHint: string }
  | { type: 'memory.updated'; file: string; summary: string; updated_at: number }
  | { type: 'ledger.update'; ledger: LedgerRecord }
  | { type: 'ear.status'; meeting_id?: string; ok: boolean; alert?: string }
  | { type: 'session.updated'; session: SessionSummary }
  | { type: 'message.created'; session_key: string; message: SessionMessage }
  | { type: 'message.updated'; session_key: string; message: SessionMessage }
  | { type: 'matter.updated'; matter: Matter }
  | {
      type: 'matter.countdown';
      matter_id: string;
      session_key: string;
      countdown_ends_at: number;
      remaining_ms: number;
    }
  | { type: 'lane.status'; activeLanes: ActiveLaneStatus[] }
  | { type: 'trace.event'; event: TraceEvent }
  | { type: 'delegation.updated'; globalPause: GlobalPauseState; rules: DelegationRule[] }
  | { type: 'pulse.updated'; pulse: EngineeringPulseSnapshot }
  | { type: 'watcher.updated'; watcher?: LiveWatcher; watchers: LiveWatcher[]; activeCount: number }
  | { type: 'connector.updated'; connector?: PlatformConnector; connectors: PlatformConnector[] }
  | { type: 'autonomy.updated'; autonomy: AutonomyState; rule?: AutonomyRule }
  | { type: 'knowledge.updated'; source?: KnowledgeSource; deletedSourceId?: string; summary: KnowledgeSummary }
  | { type: 'knowledge.progress'; progress: KnowledgeProgressEvent }
  | { type: 'radar.signal'; signal: RadarSignal; stats: RadarStats };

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
    timezone?: string;
  };
  feishu: {
    app_profile: string;
    self_user_id?: string;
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
    user_key?: string;
    requester_email?: string;
    allow_local_caller?: boolean;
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
    mac_heartbeat_stale_s?: number;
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
    public_base_url?: string;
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
  /**
   * R4-02: Authentic Node `--test-reporter=tap` reports captured directly via isolated
   * `--test-reporter-destination` temp files by `executeParameterizedCommand`, immune to
   * `--test-isolation=none` `console.log`/`stderr`/`process.on("exit")` stdout pollution.
   */
  structuredTapReports?: string[];
  /**
   * R4-02: Non-zero exit codes captured at runtime by the `PATH` `node` shim inside
   * `executeParameterizedCommand` for child `node --test` / `node --run` invocations
   * whose exit status might otherwise be masked by shell pipelines (`| cat`, `| sed 1d`).
   */
  structuredNodeFailures?: string[];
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
  networkAccess?: boolean;
  configOverrides?: string[];
  prompt: string;
  imagePaths?: string[];
  skills?: string[];
  outputSchemaPath?: string;
  outputFilePath?: string;
  model?: string;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
  stallTimeoutMs?: number;
  maxRetries?: number;
  disableRetry?: boolean;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  onEvent?: (ev: Record<string, unknown>) => void;
}

export interface CodexResumeOptions {
  threadId: string;
  cwd: string;
  sandbox?: 'read-only' | 'workspace-write';
  networkAccess?: boolean;
  configOverrides?: string[];
  prompt: string;
  imagePaths?: string[];
  skills?: string[];
  outputSchemaPath?: string;
  outputFilePath?: string;
  model?: string;
  skipGitRepoCheck?: boolean;
  stallTimeoutMs?: number;
  disableRetry?: boolean;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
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

export interface TreeFileLockEntry {
  path: string;
  mode: string;
  blobSha: string;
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
  diffStatSince?(
    worktreePath: string,
    baseSha: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }>;
  changedFiles(worktreePath: string): Promise<string[]>;
  changedFilesSince?(worktreePath: string, baseSha: string): Promise<string[]>;
  fileSha(filePath: string): Promise<string>;
  headSha(repoOrWorktreePath: string, ref?: string): Promise<string>;
  commitAll(worktreePath: string, message: string): Promise<string>;
  push(worktreePath: string, branch: string): Promise<void>;
  pushRefspec?(worktreePath: string, sha: string, branch: string): Promise<void>;
  remoteHeadSha?(worktreePath: string, branch: string): Promise<string | null>;
  snapshotCandidateTree?(worktreePath: string): Promise<string>;
  diffTrees?(
    worktreePath: string,
    baseSha: string,
    candidateTreeSha: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }>;
  lockFileInTree?(worktreePath: string, treeSha: string, relPath: string): Promise<TreeFileLockEntry>;
  commitTree?(worktreePath: string, treeSha: string, message: string): Promise<string>;
  currentBranch?(worktreePath: string): Promise<string>;
  resolveRepoRoot?(worktreePath: string): Promise<string | null>;
  createAtCommit?(repoPath: string, worktreePath: string, branchName: string, commitSha: string): Promise<void>;
  resetHard?(worktreePath: string, commitSha: string): Promise<void>;
  createRevertBranch?(
    repoPath: string,
    worktreePath: string,
    baseBranch: string,
    branchName: string,
    targetCommit: string,
  ): Promise<{ revertSha: string }>;
}

/** R4-05: Repair & Spec runners require immutable Git tree-object operations (no live-diff or commitAll fallback). */
export type RepairWorktreePort = WorktreePort &
  Required<
    Pick<WorktreePort, 'snapshotCandidateTree' | 'diffTrees' | 'lockFileInTree' | 'commitTree'>
  >;

export interface NotifierPort {
  sendInterruptCard(card: Card, opts?: { uuid?: string }): Promise<{ messageId: string } | null>;
  patchCard(messageId: string, card: Card): Promise<boolean>;
  sendMatterCard?(matter: Matter, opts?: { chatId?: string; uuid?: string }): Promise<{ messageId: string } | null>;
  patchMatterCard?(messageId: string, matter: Matter): Promise<boolean>;
  sendWatchNudge(text: string): Promise<boolean>;
  sendDigestMessage(lines: string[]): Promise<boolean>;
  sendTwinReply?(
    text: string,
    opts?: { chatId?: string; replyToMsgId?: string },
  ): Promise<{ messageId: string } | null>;
  sendCardToChat?(card: Card, chatId?: string): Promise<{ messageId: string } | null>;
  addMessageReaction?(messageId: string, emojiType?: string): Promise<boolean>;
  getMessageDetail?(messageId: string): Promise<Array<Record<string, unknown>> | null>;
}

export type FreshnessCheckResult =
  | { status: 'fresh' }
  | { status: 'stale'; reason: string }
  | { status: 'unavailable'; reason: string };

export interface FreshnessProbe {
  hasHumanReply?(chatId: string, afterMsgId: string): Promise<boolean | FreshnessCheckResult>;
  getMeegoStatus?(
    url: string,
    expectedAssignee?: string,
  ): Promise<{ status: string; closed?: boolean; assigneeChanged?: boolean; unavailable?: boolean; reason?: string } | null>;
}

export interface ChoiceContinuationContext {
  opParams?: Record<string, unknown>;
  card?: Card;
  payloadSha?: string;
}

export interface JobContinuationHandler {
  onChoice?(
    jobId: string,
    choice: string,
    edits?: Record<string, unknown>,
    ctx?: ChoiceContinuationContext,
  ): Promise<void>;
  onWaitReply?(wait: WaitRecord, replyText: string, replyMsgId: string): Promise<void>;
  onStartSpec?(payload: { title: string; source_url?: string; description?: string; service_id?: string }): Promise<Card>;
  onRepoBound?(resume: { job_id: string; scenario: JobScenario; payload: Record<string, unknown> }, serviceId: string): Promise<void>;
}
