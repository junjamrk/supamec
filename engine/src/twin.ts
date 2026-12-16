import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildConnectorAddedA2UICard,
  buildDecisionA2UICard,
  buildReceiptA2UICard,
  buildWatcherCreatedA2UICard,
  type AutonomyEngine,
  type WatcherTriggeredSignal,
} from './autonomy.js';
import type { EventBus } from './bus.js';
import type { CardStore } from './cards.js';
import { expandHome, type ServiceMatchField } from './config.js';
import { formatDay, type SpyDb } from './db.js';
import { stripOutboundWatermarks, type DelegationEngine } from './delegation.js';
import type { ActionExecutor } from './execute.js';
import {
  isAutomatedSystemNotification,
  matchAgentSessionForSignal,
  type ConnectorDiscoveredItem,
  type PerceptionFunnel,
  type Tier0EvaluationResult,
} from './funnel.js';
import { detectChatIngestIntent, type KnowledgeEngine } from './knowledge.js';
import { formatErrorMeta, logError, logInfo, logWarn } from './logger.js';
import {
  MEMORY_FILE_NAMES,
  parseNaturalSchedule,
  type MemoryFileName,
  type MemoryManager,
  type RoutineSpec,
} from './memory.js';
import type { EngineeringPulseService } from './pulse.js';
import type { CodexAppServerRuntime } from './runner/app-server.js';
import { extractAgentText } from './runner/codex.js';
import { classifyIntentHeuristic, extractLarkItems } from './sensors/feishu.js';
import { buildFeishuAppLink } from './sensors/feishu-sync.js';
import type {
  A2UICardBlock,
  A2UIEntityChip,
  AutonomyDirection,
  AutopilotBlocker,
  AutopilotMode,
  AutopilotTimelineEntry,
  Card,
  CardButton,
  CodexRunnerPort,
  CommandRunner,
  DecisionVia,
  DelegationMode,
  ExecuteResponse,
  ExecutionOp,
  JobOrigin,
  LiveWatcher,
  LiveWatcherAction,
  LiveWatcherSourceKind,
  Matter,
  MatterActionMode,
  MatterCategory,
  MatterEvidence,
  MatterInvestigationFinding,
  MatterInvestigationReport,
  TaskChecklistStep,
  TaskStage,
  TaskStepKind,
  MatterKind,
  MatterPlanStep,
  NotifierPort,
  PlatformConnector,
  PlatformConnectorKind,
  RadarSignalDecision,
  ServiceConfig,
  SessionMessage,
  SessionMessageRole,
  SessionSummary,
  TranscriptEntry,
  TwinChatMessage,
  TwinMemoryUndoEntry,
  UndoDescriptor,
  WorktreePort,
} from './types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
function resolveEngineRoot(dir: string): string {
  for (const rel of ['..', join('..', '..'), join('..', '..', '..')]) {
    const candidate = join(dir, rel);
    if (existsSync(join(candidate, 'prompts')) && existsSync(join(candidate, 'schemas'))) {
      return candidate;
    }
  }
  return join(dir, '..', '..');
}
const ENGINE_ROOT = resolveEngineRoot(MODULE_DIR);

export interface SentinelInterceptionRecord {
  tool: 'lark-cli' | 'bytedcli' | 'git' | 'gh';
  args: string[];
  reason: string;
  timestamp: number;
}

/**
 * Pure deterministic classifier enforcing "Reads are free, writes are gated" (`Q11`).
 * Exported for direct unit testing AND embedded verbatim into the executable PATH shims.
 */
export function classifyCliWriteAttempt(
  tool: string,
  args: string[],
): { blocked: boolean; reason?: string } {
  const cleanTool = tool.trim().toLowerCase();

  // Only allow help flags unconditionally; `-v` / `--version` is ONLY safe when there is no subcommand
  // (otherwise `git push -v` / `git commit -v` treats `-v` as `--verbose`!).
  if (args.includes('--help') || args.includes('-h')) {
    return { blocked: false };
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v' || args[0] === '-V')) {
    return { blocked: false };
  }

  if (cleanTool === 'lark-cli') {
    if (args.includes('--dry-run')) {
      return { blocked: false };
    }
    const larkValueFlags = new Set([
      '--profile',
      '-p',
      '--as',
      '--params',
      '--data',
      '-d',
      '--body',
      '--headers',
      '--header',
      '-H',
      '--query',
      '--chat-id',
      '--message-id',
      '--message-ids',
      '--text',
      '--doc',
      '--document-id',
      '--user-id',
      '--open-id',
      '--page-size',
      '--page-token',
      '--start',
      '--end',
      '--sort-by',
      '--types',
      '--feed-group-id',
      '--api-version',
      '--format',
      '--output',
      '-o',
      '--timeout',
      '--app-id',
      '--app-secret',
      '--method',
      '-X',
      '--file',
      '-f',
    ]);
    const positional: string[] = [];
    let explicitMethod = '';
    let hasWriteBodyFlag = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (a === '-X' || a === '--method') {
        explicitMethod = (args[i + 1] ?? '').trim().toUpperCase();
        i += 1;
        continue;
      }
      if (a.startsWith('--method=')) {
        explicitMethod = a.slice('--method='.length).trim().toUpperCase();
        continue;
      }
      if (a.startsWith('-X') && a.length > 2) {
        explicitMethod = a.slice(2).replace(/^=/, '').trim().toUpperCase();
        continue;
      }
      if (
        a === '--data' ||
        a === '-d' ||
        a === '--body' ||
        a === '--file' ||
        a === '-f' ||
        a.startsWith('--data=') ||
        a.startsWith('--body=') ||
        a.startsWith('--file=')
      ) {
        hasWriteBodyFlag = true;
      }
      if (a.startsWith('-')) {
        if (!a.includes('=') && larkValueFlags.has(a)) {
          i += 1;
        }
        continue;
      }
      positional.push(a);
    }

    const p0 = (positional[0] ?? '').toLowerCase();
    const p1 = (positional[1] ?? '').toLowerCase();

    // Block `lark-cli api` mutations (e.g. `lark-cli api POST /open-apis/im/v1/messages`, `-X PUT`, or data/body payloads)
    if (p0 === 'api') {
      const httpMethod =
        explicitMethod ||
        (/^(get|head|post|put|patch|delete)$/i.test(p1) ? p1.toUpperCase() : '');
      if (httpMethod && httpMethod !== 'GET' && httpMethod !== 'HEAD') {
        return {
          blocked: true,
          reason: `lark-cli api ${httpMethod} mutation requires Sentinel card approval`,
        };
      }
      if (!httpMethod && hasWriteBodyFlag) {
        return {
          blocked: true,
          reason: 'lark-cli api payload mutation requires Sentinel card approval',
        };
      }
      return { blocked: false };
    }

    const writeShortcuts = new Set([
      '+messages-send',
      '+messages-reply',
      '+chat-create',
      '+chat-update',
      '+create',
      '+update',
      '+delete',
      '+upload',
      '+import',
      '+move',
      '+copy',
      '+media-insert',
      '+whiteboard-update',
      '+send',
      '+reply',
      '+forward',
      '+flag-create',
      '+flag-cancel',
      '+feed-shortcut-create',
      '+feed-shortcut-remove',
    ]);
    const writeShortcutVerbRe =
      /^\+.*(?:^|-)(?:send|reply|create|update|delete|remove|upload|import|move|copy|insert|forward|cancel|patch|set|add|put|post|edit|write|approve|reject|close|archive|revoke|grant|bind|unbind|share|publish)$/i;
    for (const tok of positional) {
      const low = tok.toLowerCase();
      if (writeShortcuts.has(low) || (low.startsWith('+') && writeShortcutVerbRe.test(low))) {
        return {
          blocked: true,
          reason: `lark-cli write shortcut (${positional.slice(0, 3).join(' ')}) requires Sentinel card approval`,
        };
      }
    }

    const writeMethods = new Set([
      'create',
      'update',
      'delete',
      'patch',
      'reply',
      'forward',
      'merge_forward',
      'urgent_app',
      'urgent_sms',
      'urgent_phone',
      'send',
      'batch_add_item',
      'batch_remove_item',
      'put',
      'post',
      'remove',
      'add',
      'edit',
      'revoke',
      'approve',
      'reject',
      'cancel',
      'close',
      'archive',
      'unarchive',
      'pin',
      'unpin',
      'move',
      'copy',
      'upload',
      'import',
    ]);
    for (let idx = 1; idx < positional.length && idx <= 4; idx++) {
      const tok = (positional[idx] ?? '').toLowerCase();
      if (writeMethods.has(tok)) {
        return {
          blocked: true,
          reason: `lark-cli mutation (${positional.slice(0, 4).join('.')}) requires Sentinel card approval`,
        };
      }
    }
    return { blocked: false };
  }

  if (cleanTool === 'bytedcli') {
    if (args.includes('--dry-run')) {
      return { blocked: false };
    }
    if (args.includes('--yes') || args.includes('-y')) {
      return { blocked: true, reason: 'bytedcli --yes mutation requires Sentinel card approval' };
    }
    const writeTokens = new Set([
      'create',
      'update',
      'delete',
      'remove',
      'apply',
      'approve',
      'reject',
      'publish',
      'release',
      'discard',
      'send',
      'submit',
      'disable',
      'enable',
    ]);
    const positional = args.filter((a, idx) => {
      if (a.startsWith('-')) return false;
      const prev = idx > 0 ? args[idx - 1] : '';
      if (prev && ['--site', '--profile', '--vregion', '--vdc', '--as', '--jq'].includes(prev)) {
        return false;
      }
      return true;
    });
    if (positional.some((tok) => writeTokens.has(tok.toLowerCase()))) {
      return {
        blocked: true,
        reason: `bytedcli write command (${positional.slice(0, 3).join(' ')}) requires Sentinel card approval`,
      };
    }
    return { blocked: false };
  }

  if (cleanTool === 'git') {
    if (args.includes('--dry-run')) {
      return { blocked: false };
    }
    const gitValueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);
    let gitSub = '';
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (gitValueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('-')) continue;
      gitSub = a;
      break;
    }
    if (
      [
        'push',
        'commit',
        'merge',
        'rebase',
        'reset',
        'checkout',
        'clean',
        'cherry-pick',
        'revert',
        'am',
        'apply',
        'tag',
      ].includes(gitSub)
    ) {
      return { blocked: true, reason: `git ${gitSub} in TwinAgent read-only brain is gated` };
    }
    return { blocked: false };
  }

  if (cleanTool === 'gh') {
    const ghValueFlags = new Set(['-R', '--repo', '--hostname', '-X', '--method', '-H', '--header', '-f', '-F', '--field', '--raw-field', '--input', '-q', '--jq', '-t', '--template']);
    const ghPos: string[] = [];
    let explicitMethod = '';
    let hasImplicitPostFlag = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (a === '-X' || a === '--method') {
        explicitMethod = (args[i + 1] ?? '').trim().toUpperCase();
        i += 1;
        continue;
      }
      if (a.startsWith('--method=')) {
        explicitMethod = a.slice('--method='.length).trim().toUpperCase();
        continue;
      }
      if (a.startsWith('-X') && a.length > 2) {
        explicitMethod = a.slice(2).replace(/^=/, '').trim().toUpperCase();
        continue;
      }
      if (
        a === '-f' ||
        a === '-F' ||
        a === '--field' ||
        a === '--raw-field' ||
        a === '--input' ||
        a.startsWith('--field=') ||
        a.startsWith('--raw-field=') ||
        a.startsWith('--input=') ||
        (a.startsWith('-f') && a.length > 2) ||
        (a.startsWith('-F') && a.length > 2)
      ) {
        hasImplicitPostFlag = true;
        if (!a.includes('=') && (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field' || a === '--input')) {
          i += 1;
        }
        continue;
      }
      if (a.startsWith('-')) {
        if (!a.includes('=') && ghValueFlags.has(a)) {
          i += 1;
        }
        continue;
      }
      ghPos.push(a);
    }

    const g0 = (ghPos[0] ?? '').toLowerCase();
    const g1 = (ghPos[1] ?? '').toLowerCase();

    if (g0 === 'api') {
      if (explicitMethod && explicitMethod !== 'GET' && explicitMethod !== 'HEAD') {
        return {
          blocked: true,
          reason: `gh api -X ${explicitMethod} mutation requires Sentinel card approval`,
        };
      }
      if (!explicitMethod && hasImplicitPostFlag) {
        return {
          blocked: true,
          reason: 'gh api implicit POST (-f/-F/--field/--raw-field/--input) requires Sentinel card approval',
        };
      }
      return { blocked: false };
    }

    if (
      ['pr', 'issue', 'release', 'workflow', 'run', 'repo'].includes(g0) &&
      ['create', 'merge', 'close', 'ready', 'comment', 'edit', 'reopen', 'review', 'delete', 'cancel', 'rerun', 'run'].includes(g1)
    ) {
      return {
        blocked: true,
        reason: `gh mutation (${g0} ${g1}) requires Sentinel card approval`,
      };
    }
    return { blocked: false };
  }

  return { blocked: false };
}

/**
 * Installs lightweight Node-backed Sentinel wrapper binaries (`lark-cli`, `bytedcli`, `git`, `gh`)
 * in `<stateDir>/bin` so any child `codex` process spawned by `TwinAgent` has mechanical enforcement
 * of "Reads are free, writes are gated".
 */
export class SentinelShimManager {
  readonly binDir: string;

  constructor(stateDir: string) {
    this.binDir = join(stateDir, 'bin');
  }

  ensureInstalled(): string {
    mkdirSync(this.binDir, { recursive: true });
    const guardScriptPath = join(this.binDir, '_sentinel_guard.mjs');
    const guardSource = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { delimiter, join, resolve, sep } from 'node:path';

const tool = process.argv[2] || '';
const args = process.argv.slice(3);
const classify = ${classifyCliWriteAttempt.toString()};

const selfDir = resolve(new URL('.', import.meta.url).pathname);
const worktreesRoot = resolve(selfDir, '..', 'worktrees');
const isInsideWorktree = (dirPath) => {
  const abs = resolve(dirPath);
  return abs === worktreesRoot || abs.startsWith(worktreesRoot + sep);
};

// Isolated Autopilot Worktree Escape Hatch (STRICTLY mechanical & filesystem-scoped):
// Inside <stateDir>/worktrees/* ONLY:
// - Allow local git add/commit/checkout/switch/stash & non-force push to feature branches (NEVER main/master/prod/release!)
// - Allow non-prod bytedcli SCM build & PPE test-lane deploy (NEVER prod/production/online/delete/approve!)
// - NEVER allow lark-cli outbound writes (always goes through SupaMec redline gate)
// Outside <stateDir>/worktrees/* (TwinAgent read-only brain & user's main repos): 100% strictly gated as before!
let decision = classify(tool, args);
if (decision.blocked) {
  const cwd = process.cwd();
  if (tool === 'git') {
    let targetDir = cwd;
    let gitSub = '';
    const gitValueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);
    for (let i = 0; i < args.length; i++) {
      const a = args[i] || '';
      if (a === '-C' && args[i + 1]) {
        targetDir = resolve(cwd, args[i + 1]);
        i += 1;
        continue;
      }
      if (gitValueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('-')) continue;
      gitSub = a.toLowerCase();
      break;
    }
    if (isInsideWorktree(targetDir)) {
      if (['add', 'commit', 'checkout', 'switch', 'stash'].includes(gitSub)) {
        decision = { blocked: false };
      } else if (gitSub === 'push') {
        const joined = args.join(' ');
        const isForce = args.some((a) => a === '-f' || a === '--force' || a.startsWith('--force-with-lease'));
        const targetsProtected = /(?:^|\\s|:)(?:main|master|prod|production|release)(?:\\s|$)/i.test(joined);
        if (!isForce && !targetsProtected) {
          decision = { blocked: false };
        }
      }
    }
  } else if (tool === 'bytedcli' && isInsideWorktree(cwd)) {
    const joined = args.join(' ');
    const touchesProdOrDanger =
      /(?:\\b(?:prod|production|online|delete|remove|discard|approve|reject)\\b)/i.test(joined);
    const isSafePpeOrScm = /(?:ppe_[A-Za-z0-9_-]+|\\bscm\\b|\\bbuild\\b|\\bpkg\\b)/i.test(joined);
    if (!touchesProdOrDanger && isSafePpeOrScm) {
      decision = { blocked: false };
    }
  }
}

if (decision.blocked) {
  const outPath = process.env.SUPAMEC_SENTINEL_PROPOSALS;
  if (outPath) {
    try {
      appendFileSync(
        outPath,
        JSON.stringify({ tool, args, reason: decision.reason, timestamp: Date.now() }) + '\\n',
        'utf8',
      );
    } catch {}
  }
  process.stderr.write(
    '[SENTINEL_INTERCEPTED] ' +
      (decision.reason || 'External write blocked') +
      '. Do NOT retry directly; explain your finding and include a <twin_action> card proposal if not already queued.\\n',
  );
  process.exit(42);
}

const rawPath = process.env.SUPAMEC_REAL_PATH || process.env.PATH || '';
const searchDirs = rawPath
  .split(delimiter)
  .map((d) => d.trim())
  .filter((d) => d && resolve(d) !== selfDir);

let realBin = null;
for (const dir of searchDirs) {
  const cand = join(dir, tool);
  if (existsSync(cand)) {
    realBin = cand;
    break;
  }
}

if (!realBin) {
  process.stderr.write(tool + ': command not found in SUPAMEC_REAL_PATH\\n');
  process.exit(127);
}

const res = spawnSync(realBin, args, {
  stdio: 'inherit',
  env: { ...process.env, PATH: searchDirs.join(delimiter) },
});
if (res.error) {
  process.stderr.write(String(res.error.message || res.error) + '\\n');
  process.exit(1);
}
process.exit(res.status ?? 0);
`;
    writeFileSync(guardScriptPath, guardSource, 'utf8');
    chmodSync(guardScriptPath, 0o755);

    const nodePath = process.execPath;
    for (const tool of ['lark-cli', 'bytedcli', 'git', 'gh'] as const) {
      const shimPath = join(this.binDir, tool);
      const shimContent = `#!/bin/sh\nexec "${nodePath}" "${guardScriptPath}" "${tool}" "$@"\n`;
      writeFileSync(shimPath, shimContent, 'utf8');
      chmodSync(shimPath, 0o755);
    }

    return this.binDir;
  }

  buildGuardedEnv(proposalFilePath: string, basePath = process.env.PATH ?? ''): Record<string, string> {
    this.ensureInstalled();
    const delimiter = process.platform === 'win32' ? ';' : ':';
    const filtered = basePath
      .split(delimiter)
      .filter((p) => p && p !== this.binDir);
    const realPath = filtered.join(delimiter);
    return {
      SUPAMEC_REAL_PATH: realPath,
      SUPAMEC_SENTINEL_PROPOSALS: proposalFilePath,
      PATH: [this.binDir, realPath].filter(Boolean).join(delimiter),
    };
  }
}

export type TwinStructuredAction =
  | {
      kind: 'propose_reply';
      chat_id: string;
      chat_name?: string;
      sender_name?: string;
      message_id: string;
      draft: string;
      summary?: string;
      why?: string;
    }
  | {
      kind: 'propose_send';
      chat_id?: string;
      chat_name?: string;
      draft: string;
      summary?: string;
      why?: string;
    }
  | {
      kind: 'propose_todo';
      title: string;
      due?: string;
      why?: string;
    }
  | {
      kind: 'spawn_fix';
      meego_url: string;
      service_id?: string;
    }
  | {
      kind: 'spawn_spec';
      title: string;
      source_url?: string;
      description?: string;
      service_id?: string;
    }
  | {
      kind: 'spawn_steward';
      title: string;
      source_url?: string;
      chat_id?: string;
      chat_name?: string;
      description?: string;
    }
  | {
      kind: 'remember';
      file?: MemoryFileName;
      bullet: string;
    }
  | {
      kind: 'routine_upsert';
      id?: string;
      title?: string;
      schedule: string;
      instruction: string;
      silent_empty?: boolean;
    }
  | {
      kind: 'routine_remove';
      id: string;
    }
  | {
      kind: 'chat_tier';
      chat_id?: string;
      chat_name?: string;
      tier: 'watched' | 'muted' | 'alert';
      label?: string;
    }
  | {
      kind: 'bind_repo';
      service_id?: string;
      repo_name?: string;
      alert_service?: string;
      soc_rule?: string;
      meego_module?: string;
      keyword?: string;
      chat_id?: string;
      chat_name?: string;
    }
  | {
      kind: 'answer_card';
      thread_key?: string;
      text: string;
      choice?: string;
    }
  | {
      kind: 'propose_matter';
      origin_session_key?: string;
      origin_title?: string;
      anchor_msg_id?: string;
      matter_kind?: MatterKind;
      category?: MatterCategory;
      priority?: Matter['priority'];
      title: string;
      judgment?: string;
      confidence?: number;
      draft_text: string;
      evidence?: MatterEvidence[];
      follow_up_plan?: MatterPlanStep[];
      sender_id?: string;
      sender_name?: string;
    }
  | {
      kind: 'set_delegation';
      scope_type: 'global' | 'session' | 'person' | 'category';
      scope_target: string;
      category?: MatterCategory;
      mode: DelegationMode;
      delay_seconds?: number;
      label?: string;
    }
  | {
      kind: 'spawn_codex_worktree';
      repo_name?: string;
      repo_path?: string;
      title?: string;
      prompt: string;
    }
  | {
      kind: 'create_watcher';
      title: string;
      source_kind?: LiveWatcherSourceKind;
      target_chat_id?: string;
      target_chat_name?: string;
      target_sender_id?: string;
      target_sender_name?: string;
      match_keywords?: string[];
      condition_desc: string;
      on_match_action?: LiveWatcherAction;
      action_prompt?: string;
      route_session_key?: string;
      deadline_hours?: number;
    }
  | {
      kind: 'manage_watcher';
      watcher_id: string;
      op: 'pause' | 'resume' | 'cancel' | 'delete';
    }
  | {
      kind: 'enable_connector';
      connector_kind: PlatformConnectorKind;
      name?: string;
      command?: string;
      base_interval_s?: number;
      route_session_key?: string;
      config?: Record<string, unknown>;
    }
  | {
      kind: 'tune_autonomy';
      direction: AutonomyDirection;
      scope_hint: string;
      target_chat_id?: string;
      target_sender_id?: string;
      target_sender_name?: string;
      category?: MatterCategory;
      keywords?: string[];
      description?: string;
    }
  | {
      kind: 'ingest_knowledge';
      input: string;
      note?: string;
      title?: string;
    }
  | {
      kind: 'spawn_topic_session';
      title: string;
      summary?: string;
      chat_id?: string;
      keywords?: string[];
      service_ids?: string[];
    };

export function extractTwinActions(rawText: string): {
  cleanText: string;
  actions: TwinStructuredAction[];
} {
  const actions: TwinStructuredAction[] = [];
  const blockRe = /<twin_action>\s*([\s\S]*?)\s*<\/twin_action>/gi;
  const cleanText = rawText
    .replace(blockRe, (_full, inner: string) => {
      try {
        const parsed = JSON.parse(inner.trim()) as TwinStructuredAction;
        if (parsed && typeof parsed === 'object' && typeof parsed.kind === 'string') {
          actions.push(parsed);
        }
      } catch {
        // ignore malformed block
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanText, actions };
}

function flagValue(args: string[], flagNames: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    for (const f of flagNames) {
      if (a === f && typeof args[i + 1] === 'string') {
        return args[i + 1];
      }
      if (a.startsWith(`${f}=`)) {
        return a.slice(f.length + 1);
      }
    }
  }
  return undefined;
}

export function interceptedWriteToAction(rec: SentinelInterceptionRecord): TwinStructuredAction | null {
  if (rec.tool === 'lark-cli') {
    const sub1 = rec.args[1] ?? '';
    if (sub1 === '+messages-reply') {
      const msgId = flagValue(rec.args, ['--message-id', '-m']) ?? '';
      const chatId = flagValue(rec.args, ['--chat-id', '-c']) ?? '';
      const text = flagValue(rec.args, ['--text', '--content']) ?? '';
      if (msgId && text) {
        return {
          kind: 'propose_reply',
          chat_id: chatId,
          message_id: msgId,
          draft: text,
          summary: '拦截到的飞书回复草稿',
          why: 'Sentinel 门禁自动拦截外部发消息请求并转为确认卡',
        };
      }
    }
    if (sub1 === '+messages-send') {
      const chatId = flagValue(rec.args, ['--chat-id', '--user-id', '-c']) ?? '';
      const text = flagValue(rec.args, ['--text', '--content']) ?? '';
      if (chatId && text) {
        return {
          kind: 'propose_send',
          chat_id: chatId,
          draft: text,
          summary: '拦截到的飞书发送草稿',
          why: 'Sentinel 门禁自动拦截外部发消息请求并转为确认卡',
        };
      }
    }
    if (rec.args[0] === 'task' && sub1 === '+create') {
      const title = flagValue(rec.args, ['--summary', '--title']) ?? '';
      const due = flagValue(rec.args, ['--due']);
      if (title) {
        return {
          kind: 'propose_todo',
          title,
          due,
          why: 'Sentinel 门禁自动拦截创建待办请求并转为确认卡',
        };
      }
    }
  }
  if (
    (rec.tool === 'git' && rec.args.includes('push')) ||
    (rec.tool === 'gh' && rec.args[0] === 'pr' && rec.args[1] === 'create') ||
    (rec.tool === 'bytedcli' && rec.args.includes('mr') && rec.args.includes('create'))
  ) {
    const title = flagValue(rec.args, ['--title', '-t']) ?? '推送隔离分支并创建 Draft PR';
    const body = flagValue(rec.args, ['--body', '-b']) ?? `Sentinel 门禁拦截到外推命令：${rec.tool} ${rec.args.join(' ')}`;
    return {
      kind: 'propose_matter',
      matter_kind: 'git_pr',
      category: 'sensitive',
      priority: 'briefing',
      title,
      judgment: `Sentinel 写门禁已拦截 ${rec.tool} 外推操作（${rec.reason}），请审核 Diff 后再一键推送 Draft PR。`,
      draft_text: body,
    };
  }
  return null;
}

export interface ResolvedChatCandidate {
  chat_id: string;
  name: string;
  member_count?: number;
}

export interface TwinAgentCallbacks {
  onSpawnFix?: (payload: {
    meego_url: string;
    service_id?: string;
    origin?: JobOrigin;
  }) => Promise<{ job_id: string } | null>;
  onSpawnSpec?: (payload: {
    title: string;
    source_url?: string;
    description?: string;
    service_id?: string;
    origin?: JobOrigin;
  }) => Promise<{ job_id?: string; thread_key: string } | null>;
  onSpawnSteward?: (payload: {
    title: string;
    source_url?: string;
    chat_id?: string;
    chat_name?: string;
    description?: string;
    origin?: JobOrigin;
  }) => Promise<{ job_id: string; thread_key: string } | null>;
  onChatTierUpdated?: () => void;
  onBindRepo?: (payload: {
    service_id: string;
    alert_service?: string;
    soc_rule?: string;
    meego_module?: string;
    keyword?: string;
    chat_id?: string;
    chat_name?: string;
  }) => Promise<{ ok: boolean; boundFields: Array<{ field: ServiceMatchField; value: string }>; error?: string }>;
  onAnswerCard?: (payload: {
    thread_key?: string;
    text: string;
    choice?: string;
    via: 'web' | 'mac' | 'feishu' | 'routine';
  }) => Promise<{ ok: boolean; summary: string; card?: Card; error?: string }>;
  listServices?: () => ServiceConfig[];
  tryAutoExecuteWithGrant?: (card: Card) => Promise<ExecuteResponse | null>;
}

export interface TwinAgentOptions {
  stateDir: string;
  db: SpyDb;
  bus: EventBus;
  cards: CardStore;
  executor: ActionExecutor;
  memory: MemoryManager;
  codex: CodexRunnerPort;
  appServer?: CodexAppServerRuntime;
  delegation?: DelegationEngine;
  autonomy?: AutonomyEngine;
  funnel?: PerceptionFunnel;
  knowledge?: KnowledgeEngine;
  worktree?: WorktreePort;
  pulse?: EngineeringPulseService;
  worktreeRoot?: string;
  baseBranch?: string;
  cmd?: CommandRunner;
  larkCliBin?: string;
  larkProfileProvider?: () => string;
  notifier?: NotifierPort;
  pushCardToFeishu?: (card: Card, chatId?: string) => Promise<void>;
  promptsDir?: string;
  cwd?: string;
  callbacks?: TwinAgentCallbacks;
  consumeCodexBudget?: () => { allowed: boolean; error?: string };
  now?: () => number;
}

export interface TwinChatTurnResult {
  ok: boolean;
  session_key: string;
  user_message: TwinChatMessage;
  assistant_message: TwinChatMessage;
  cards: Card[];
  spawned_jobs: string[];
  memory_updates: string[];
  memory_undo_entries?: TwinMemoryUndoEntry[];
  intercepted_writes: SentinelInterceptionRecord[];
  error?: string;
}

export interface TwinRoutineRunResult {
  ok: boolean;
  routine_id: string;
  silent: boolean;
  surfaced: boolean;
  assistant_message?: TwinChatMessage;
  cards: Card[];
  spawned_jobs: string[];
  memory_updates: string[];
  error?: string;
}

function isNoOpRoutineText(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  return /^(?:NO_OP|NOOP|无异常|暂无异常|无实质风险|暂无需要处理事项|一切正常)[。！!.\s]*$/i.test(clean);
}

function computeSimpleLineDiff(prev: string, next: string): { added: string[]; removed: string[] } {
  const prevLines = new Set(
    prev
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')),
  );
  const nextLines = new Set(
    next
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')),
  );
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of nextLines) {
    if (!prevLines.has(line)) added.push(line);
  }
  for (const line of prevLines) {
    if (!nextLines.has(line)) removed.push(line);
  }
  return { added: added.slice(0, 4), removed: removed.slice(0, 4) };
}

export class TwinAgent {
  private readonly stateDir: string;
  private readonly twinWorkspaceDir: string;
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly cards: CardStore;
  private readonly executor: ActionExecutor;
  private readonly memory: MemoryManager;
  private readonly codex: CodexRunnerPort;
  private readonly appServer?: CodexAppServerRuntime;
  private readonly delegation?: DelegationEngine;
  private readonly autonomy?: AutonomyEngine;
  private readonly funnel?: PerceptionFunnel;
  private readonly knowledge?: KnowledgeEngine;
  private readonly worktree?: WorktreePort;
  private readonly pulse?: EngineeringPulseService;
  private readonly worktreeRoot: string;
  private readonly baseBranch: string;
  private readonly cmd?: CommandRunner;
  private readonly larkCliBin: string;
  private readonly larkProfileProvider?: () => string;
  private readonly notifier?: NotifierPort;
  private readonly pushCardToFeishu?: (card: Card, chatId?: string) => Promise<void>;
  private readonly promptsDir: string;
  private readonly shim: SentinelShimManager;
  private readonly callbacks: TwinAgentCallbacks;
  private readonly consumeCodexBudget?: () => { allowed: boolean; error?: string };
  private readonly now: () => number;
  private static readonly SESSION_THREAD_IDLE_TTL_MS = 24 * 3_600_000;
  private static readonly SESSION_THREAD_MAX_TURNS = 24;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private routineQueue: Promise<unknown> = Promise.resolve();
  private readonly chatTurnQueues = new Map<string, Promise<unknown>>();
  private readonly memorySnapshots = new Map<string, Record<string, string>>();
  private readonly selfLedgerIdsBySession = new Map<string, Set<string>>();

  constructor(opts: TwinAgentOptions) {
    this.stateDir = opts.stateDir;
    this.twinWorkspaceDir = join(opts.stateDir, 'ctx', 'twin-ws');
    mkdirSync(this.twinWorkspaceDir, { recursive: true });
    this.db = opts.db;
    this.bus = opts.bus;
    this.cards = opts.cards;
    this.executor = opts.executor;
    this.memory = opts.memory;
    this.codex = opts.codex;
    this.appServer = opts.appServer;
    this.delegation = opts.delegation;
    this.autonomy = opts.autonomy;
    this.funnel = opts.funnel;
    this.knowledge = opts.knowledge;
    this.worktree = opts.worktree;
    this.pulse = opts.pulse;
    this.worktreeRoot = opts.worktreeRoot ?? join(opts.stateDir, 'worktrees');
    this.baseBranch = opts.baseBranch ?? 'main';
    this.cmd = opts.cmd;
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.larkProfileProvider = opts.larkProfileProvider;
    this.notifier = opts.notifier;
    this.pushCardToFeishu = opts.pushCardToFeishu;
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.shim = new SentinelShimManager(opts.stateDir);
    this.callbacks = opts.callbacks ?? {};
    this.consumeCodexBudget = opts.consumeCodexBudget;
    this.now = opts.now ?? (() => Date.now());
    this.memorySnapshots.set('twin:chief', this.captureMemorySnapshot());
  }

  getShimBinDir(): string {
    return this.shim.ensureInstalled();
  }

  getWorkspaceDir(): string {
    mkdirSync(this.twinWorkspaceDir, { recursive: true });
    return this.twinWorkspaceDir;
  }

  private captureMemorySnapshot(): Record<string, string> {
    const snap: Record<string, string> = {};
    for (const file of MEMORY_FILE_NAMES) {
      snap[file] = this.memory.read(file);
    }
    return snap;
  }

  /**
   * Serializes foreground user turns per chief session so concurrent Web / Mac / Feishu 1v1 inputs
   * cleanly preserve conversational order on the persistent Codex thread WITHOUT ever being blocked
   * by background routines (`routineQueue`).
   */
  chat(input: {
    text: string;
    sessionKey?: string;
    via?: 'web' | 'mac' | 'feishu' | 'routine';
    feishuChatId?: string;
    feishuReplyToMsgId?: string;
  }): Promise<TwinChatTurnResult> {
    const next = this.turnQueue
      .catch(() => {})
      .then(() => this.runTurn(input));
    this.turnQueue = next;
    return next;
  }

  /**
   * P0-3: Executes a scheduled proactive routine on an isolated background queue (`routineQueue`)
   * so it NEVER blocks foreground user turns, NEVER broadcasts synthetic routine prompts or chunks
   * into `twin:chief`, stays silent on `NO_OP` (respecting `silentWhenEmpty`), and proactively
   * promotes real findings into `twin:chief` + Feishu 1v1 with cards!
   */
  runRoutine(routine: RoutineSpec): Promise<TwinRoutineRunResult> {
    const next = this.routineQueue
      .catch(() => {})
      .then(() => this.executeRoutineInternal(routine));
    this.routineQueue = next;
    return next;
  }

  private async executeRoutineInternal(routine: RoutineSpec): Promise<TwinRoutineRunResult> {
    const ts = this.now();
    if (this.consumeCodexBudget) {
      const gate = this.consumeCodexBudget();
      if (!gate.allowed) {
        return {
          ok: false,
          routine_id: routine.id,
          silent: true,
          surfaced: false,
          cards: [],
          spawned_jobs: [],
          memory_updates: [],
          error: gate.error ?? 'budget_cap',
        };
      }
    }

    mkdirSync(this.twinWorkspaceDir, { recursive: true });
    const proposalsDir = join(this.stateDir, 'ctx', 'proposals');
    mkdirSync(proposalsDir, { recursive: true });
    const proposalFile = join(proposalsDir, `routine_${routine.id}_${ts}_${randomUUID().slice(0, 6)}.jsonl`);
    const guardedEnv = this.shim.buildGuardedEnv(proposalFile);

    const routinePrompt = this.buildTurnPrompt(
      `【定时主动巡检·${routine.title}】请用只读工具实际核查以下事项：${routine.instruction}\n` +
        '要求：如果确实存在风险、重要未回私聊/@我、会议冲突或需拍板事项，请给出简洁结论并附上必要的 <twin_action> 卡片；如果核查后没有任何需要打扰本人的实质事项，请严格只回复 NO_OP（不要加任何寒暄或解释）。',
      false,
      `twin:routine:${routine.id}`,
    );

    const appServerOffset = this.appServer?.snapshotSentinelOffset() ?? 0;
    let runOk = false;
    let runRawText = '';
    let runThreadId: string | null = null;
    let runError: string | undefined;

    if (this.appServer) {
      const res = await this.appServer.runTurn({
        sessionKey: 'chief',
        sessionTitle: '🏠 Mec',
        prompt: routinePrompt,
        userText: routine.instruction,
        cwd: this.twinWorkspaceDir,
        taskKind: 'routine',
        env: guardedEnv,
      });
      runOk = res.ok;
      runRawText = res.rawText;
      runThreadId = res.threadId;
      runError = res.error;
    } else {
      const res = await this.codex.exec({
        cwd: this.twinWorkspaceDir,
        sandbox: 'workspace-write',
        networkAccess: true,
        ephemeral: true,
        prompt: routinePrompt,
        skipGitRepoCheck: true,
        env: guardedEnv,
      });
      runOk = res.ok;
      runRawText = res.rawText;
      runThreadId = res.threadId;
      runError = res.error;
    }

    const intercepted = [
      ...this.consumeInterceptedProposals(proposalFile),
      ...(this.appServer?.readSentinelProposalsSince(appServerOffset).proposals ?? []),
    ];
    const rawOutput = runRawText || '';
    const parsed = extractTwinActions(rawOutput);
    const combinedActions = this.mergeInterceptedActions(parsed.actions, intercepted);

    const applied = await this.applyActions(combinedActions, {
      via: 'routine',
      codexThread: runThreadId,
    });

    const hasSubstantiveAction =
      applied.cards.length > 0 ||
      applied.spawnedJobs.length > 0 ||
      applied.memorySummaries.length > 0 ||
      applied.actionNotes.length > 0;
    const isNoOp = isNoOpRoutineText(parsed.cleanText);

    // P0-3: Never misreport a failed Codex routine run as "no risk / NO_OP"!
    if (!runOk && !hasSubstantiveAction) {
      return {
        ok: false,
        routine_id: routine.id,
        silent: true,
        surfaced: false,
        cards: [],
        spawned_jobs: [],
        memory_updates: [],
        error: runError ?? 'routine_codex_failed',
      };
    }

    if (isNoOp && !hasSubstantiveAction) {
      if (!routine.silentWhenEmpty) {
        const dayKey = formatDay(ts);
        const fyiCard = await this.cards.upsert({
          thread_key: `routine:fyi:${routine.id}:${dayKey}`,
          type: 'report',
          channel: 'digest',
          lines: [
            `【主动巡检·${routine.title}】当前无实质风险或漏项`,
            `已核查：${routine.instruction.slice(0, 68)}`,
            '因为：已按约定留一行 FYI 简报（silent_empty=false）',
          ],
          buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
          detail: { display_title: `主动巡检·${routine.title}` },
        });
        return {
          ok: runOk,
          routine_id: routine.id,
          silent: true,
          surfaced: false,
          cards: [fyiCard],
          spawned_jobs: [],
          memory_updates: [],
        };
      }
      return {
        ok: runOk,
        routine_id: routine.id,
        silent: true,
        surfaced: false,
        cards: [],
        spawned_jobs: [],
        memory_updates: [],
      };
    }

    const bodyParts = [
      !isNoOp ? parsed.cleanText : '',
      ...applied.actionNotes,
    ].filter(Boolean);
    const summaryBody =
      bodyParts.join('\n') ||
      (applied.cards.length > 0
        ? `已准备好 ${applied.cards.length} 张确认卡待你拍板。`
        : '巡检发现需要关注的事项。');
    const chiefContent = `【主动巡检·${routine.title}】\n${summaryBody}`;

    const assistantMsg: TwinChatMessage = {
      id: `msg_${this.now()}_${randomUUID().slice(0, 8)}`,
      session_key: 'twin:chief',
      role: 'assistant',
      content: chiefContent,
      via: 'routine',
      ...(applied.cards.length > 0 ? { card_keys: applied.cards.map((c) => c.thread_key) } : {}),
      ...(applied.spawnedJobs.length > 0 ? { job_ids: applied.spawnedJobs } : {}),
      ...(applied.memorySummaries.length > 0 ? { memory_updates: applied.memorySummaries } : {}),
      ...(applied.memoryUndoEntries.length > 0 ? { memory_undo_entries: applied.memoryUndoEntries } : {}),
      ...(applied.quickReplies.length > 0 ? { quick_replies: applied.quickReplies } : {}),
      created_at: this.now(),
    };
    this.db.appendTwinMessage(assistantMsg);
    this.bus.emit({ type: 'twin.message', message: assistantMsg });

    // Also surface routine finding into Ghost Lark 2.0 `chief` session!
    const { message: chiefMsg } = this.db.upsertSessionMessage({
      session_key: 'chief',
      ext_id: `routine_${routine.id}_${ts}`,
      role: 'chief_briefing',
      sender_name: '🏠 Mec · 主动巡检',
      content: chiefContent,
      rich_meta: {
        briefing_trigger: 'routine',
        matter_ids: this.db.listOpenMatters(15).map((m) => m.id),
      },
      created_at: assistantMsg.created_at,
    });
    this.bus.emit({ type: 'message.created', session_key: 'chief', message: chiefMsg });

    // Proactively push real routine findings + cards to Feishu 1v1!
    await this.deliverFeishuReplyIfNeeded('routine', chiefContent, applied.cards, {});

    return {
      ok: runOk,
      routine_id: routine.id,
      silent: false,
      surfaced: true,
      assistant_message: assistantMsg,
      cards: applied.cards,
      spawned_jobs: applied.spawnedJobs,
      memory_updates: applied.memorySummaries,
      ...(runOk ? {} : { error: runError }),
    };
  }

  private async runTurn(input: {
    text: string;
    sessionKey?: string;
    via?: 'web' | 'mac' | 'feishu' | 'routine';
    feishuChatId?: string;
    feishuReplyToMsgId?: string;
  }): Promise<TwinChatTurnResult> {
    const sessionKey = (input.sessionKey ?? 'twin:chief').trim() || 'twin:chief';
    const via = input.via ?? 'web';
    const text = input.text.trim();
    const ts = this.now();

    const userMsg: TwinChatMessage = {
      id: `msg_${ts}_${randomUUID().slice(0, 8)}`,
      session_key: sessionKey,
      role: 'user',
      content: text,
      via,
      created_at: ts,
    };
    this.db.appendTwinMessage(userMsg);
    this.bus.emit({ type: 'twin.message', message: userMsg });

    // Check deterministic zero-token fast-path ONLY for unambiguous explicit directives
    // (explicit oc_xxx chat_tier, explicit schedule, or explicit 记住：)
    const fastActions = this.tryParseInstantDirectives(text);
    if (fastActions) {
      const baselineTs = this.now();
      const baselineMemSnap = this.captureMemorySnapshot();
      const applied = await this.applyActions(fastActions.actions, {
        via,
        feishuChatId: input.feishuChatId,
        feishuReplyToMsgId: input.feishuReplyToMsgId,
      });
      const replyText = [fastActions.reply, ...applied.actionNotes].filter(Boolean).join('\n');
      const assistantMsg: TwinChatMessage = {
        id: `msg_${this.now()}_${randomUUID().slice(0, 8)}`,
        session_key: sessionKey,
        role: 'assistant',
        content: replyText,
        via,
        ...(applied.cards.length > 0 ? { card_keys: applied.cards.map((c) => c.thread_key) } : {}),
        ...(applied.spawnedJobs.length > 0 ? { job_ids: applied.spawnedJobs } : {}),
        ...(applied.memorySummaries.length > 0 ? { memory_updates: applied.memorySummaries } : {}),
        ...(applied.memoryUndoEntries.length > 0 ? { memory_undo_entries: applied.memoryUndoEntries } : {}),
        ...(applied.quickReplies.length > 0 ? { quick_replies: applied.quickReplies } : {}),
        created_at: this.now(),
      };
      this.db.appendTwinMessage(assistantMsg);
      this.bus.emit({ type: 'twin.message', message: assistantMsg });
      this.advanceTurnWatermark(sessionKey, {
        baselineTs,
        baselineMemSnap,
        mutatedFiles: applied.memoryUndoEntries.map((e) => e.file),
        selfLedgerIds: applied.memoryUndoEntries.map((e) => e.ledger_id),
      });
      await this.deliverFeishuReplyIfNeeded(via, assistantMsg.content, applied.cards, input);
      return {
        ok: true,
        session_key: sessionKey,
        user_message: userMsg,
        assistant_message: assistantMsg,
        cards: applied.cards,
        spawned_jobs: applied.spawnedJobs,
        memory_updates: applied.memorySummaries,
        memory_undo_entries: applied.memoryUndoEntries,
        intercepted_writes: [],
      };
    }

    if (this.consumeCodexBudget) {
      const gate = this.consumeCodexBudget();
      if (!gate.allowed) {
        const errText = `今日 Codex 调用额度已达上限（${gate.error ?? 'budget_cap'}），当前仅维持零 Token 规则感知与卡片审批。`;
        const assistantMsg: TwinChatMessage = {
          id: `msg_${this.now()}_${randomUUID().slice(0, 8)}`,
          session_key: sessionKey,
          role: 'assistant',
          content: errText,
          via,
          created_at: this.now(),
        };
        this.db.appendTwinMessage(assistantMsg);
        this.bus.emit({ type: 'twin.message', message: assistantMsg });
        return {
          ok: false,
          session_key: sessionKey,
          user_message: userMsg,
          assistant_message: assistantMsg,
          cards: [],
          spawned_jobs: [],
          memory_updates: [],
          intercepted_writes: [],
          error: gate.error ?? 'budget_cap',
        };
      }
    }

    mkdirSync(this.twinWorkspaceDir, { recursive: true });
    const proposalsDir = join(this.stateDir, 'ctx', 'proposals');
    mkdirSync(proposalsDir, { recursive: true });
    const proposalFile = join(proposalsDir, `turn_${ts}_${randomUUID().slice(0, 8)}.jsonl`);
    const guardedEnv = this.shim.buildGuardedEnv(proposalFile);

    const threadCursorKey = `twin:codex_thread:${sessionKey}`;
    const existingThreadId = (this.db.getCursor(threadCursorKey) ?? '').trim() || null;
    const streamingMsgId = `msg_${ts + 1}_${randomUUID().slice(0, 8)}`;

    // P1-5: Capture pre-Codex baseline timestamp & memory snapshot so any ledger approvals,
    // finished background jobs, or Web memory edits occurring WHILE Codex is thinking are
    // NEVER swallowed and will surface cleanly on the very next turn!
    const turnBaselineTs = this.now();
    const turnBaselineMemSnap = this.captureMemorySnapshot();
    const prompt = this.buildTurnPrompt(text, Boolean(existingThreadId), sessionKey);
    let emittedDelta = false;
    let streamedAccum = '';

    const onEvent = (ev: Record<string, unknown>): void => {
      const extracted = extractAgentText(ev);
      if (!extracted) return;
      if (extracted.isDelta) {
        emittedDelta = true;
        streamedAccum += extracted.text;
        this.bus.emit({
          type: 'twin.chunk',
          session_key: sessionKey,
          message_id: streamingMsgId,
          chunk: extracted.text,
          done: false,
        });
      } else if (!emittedDelta) {
        streamedAccum = extracted.text;
        this.bus.emit({
          type: 'twin.chunk',
          session_key: sessionKey,
          message_id: streamingMsgId,
          chunk: extracted.text,
          done: false,
        });
      }
    };

    const runRes = existingThreadId
      ? await this.codex.resume({
          threadId: existingThreadId,
          cwd: this.twinWorkspaceDir,
          sandbox: 'workspace-write',
          networkAccess: true,
          prompt,
          skipGitRepoCheck: true,
          env: guardedEnv,
          onEvent,
        })
      : await this.codex.exec({
          cwd: this.twinWorkspaceDir,
          sandbox: 'workspace-write',
          networkAccess: true,
          prompt,
          skipGitRepoCheck: true,
          env: guardedEnv,
          onEvent,
        });

    this.bus.emit({
      type: 'twin.chunk',
      session_key: sessionKey,
      message_id: streamingMsgId,
      chunk: '',
      done: true,
    });

    if (runRes.threadId) {
      this.db.setCursor(threadCursorKey, runRes.threadId, this.now());
    } else if (!runRes.ok && existingThreadId) {
      // Clear broken session thread so next turn cleanly starts fresh
      this.db.setCursor(threadCursorKey, '', this.now());
    }

    const intercepted = this.consumeInterceptedProposals(proposalFile);
    const rawOutput = runRes.rawText || streamedAccum || '';
    const parsed = extractTwinActions(rawOutput);
    const combinedActions = this.mergeInterceptedActions(parsed.actions, intercepted);

    const applied = await this.applyActions(combinedActions, {
      via,
      feishuChatId: input.feishuChatId,
      feishuReplyToMsgId: input.feishuReplyToMsgId,
      codexThread: runRes.threadId ?? existingThreadId,
    });

    const parts: string[] = [];
    if (parsed.cleanText) parts.push(parsed.cleanText);
    for (const note of applied.actionNotes) {
      if (note && !parsed.cleanText.includes(note)) {
        parts.push(note);
      }
    }
    let finalReplyText = parts.join('\n').trim();
    if (!finalReplyText) {
      if (applied.cards.length > 0) {
        finalReplyText = `已为你准备好 ${applied.cards.length} 张确认卡，核对无误点一下即可执行。`;
      } else if (applied.spawnedJobs.length > 0) {
        finalReplyText = `已在后台拉起异步任务，跑出结论后会第一时间同步进展并推送确认卡。`;
      } else if (!runRes.ok) {
        finalReplyText = `分身执行异常：${runRes.error ?? '未知错误'}`;
      } else {
        finalReplyText = '已处理完成。';
      }
    }

    const assistantMsg: TwinChatMessage = {
      id: streamingMsgId,
      session_key: sessionKey,
      role: 'assistant',
      content: finalReplyText,
      via,
      ...(applied.cards.length > 0 ? { card_keys: applied.cards.map((c) => c.thread_key) } : {}),
      ...(applied.spawnedJobs.length > 0 ? { job_ids: applied.spawnedJobs } : {}),
      ...(applied.memorySummaries.length > 0 ? { memory_updates: applied.memorySummaries } : {}),
      ...(applied.memoryUndoEntries.length > 0 ? { memory_undo_entries: applied.memoryUndoEntries } : {}),
      ...(applied.quickReplies.length > 0 ? { quick_replies: applied.quickReplies } : {}),
      created_at: this.now(),
    };
    this.db.appendTwinMessage(assistantMsg);
    this.bus.emit({ type: 'twin.message', message: assistantMsg });
    this.advanceTurnWatermark(sessionKey, {
      baselineTs: turnBaselineTs,
      baselineMemSnap: turnBaselineMemSnap,
      mutatedFiles: applied.memoryUndoEntries.map((e) => e.file),
      selfLedgerIds: applied.memoryUndoEntries.map((e) => e.ledger_id),
    });

    await this.deliverFeishuReplyIfNeeded(via, assistantMsg.content, applied.cards, input);

    return {
      ok: runRes.ok,
      session_key: sessionKey,
      user_message: userMsg,
      assistant_message: assistantMsg,
      cards: applied.cards,
      spawned_jobs: applied.spawnedJobs,
      memory_updates: applied.memorySummaries,
      memory_undo_entries: applied.memoryUndoEntries,
      intercepted_writes: intercepted,
      ...(runRes.ok ? {} : { error: runRes.error }),
    };
  }

  private mergeInterceptedActions(
    parsedActions: TwinStructuredAction[],
    intercepted: SentinelInterceptionRecord[],
  ): TwinStructuredAction[] {
    const combined: TwinStructuredAction[] = [...parsedActions];
    for (const rec of intercepted) {
      const converted = interceptedWriteToAction(rec);
      if (converted) {
        const duplicate = combined.some(
          (a) => a.kind === converted.kind && JSON.stringify(a) === JSON.stringify(converted),
        );
        if (!duplicate) combined.push(converted);
      }
    }
    return combined;
  }

  private advanceTurnWatermark(
    sessionKey: string,
    opts?: {
      baselineTs: number;
      baselineMemSnap: Record<string, string>;
      mutatedFiles?: string[];
      selfLedgerIds?: string[];
    },
  ): void {
    const watermarkTs = opts?.baselineTs ?? this.now();
    this.db.setCursor(`twin:last_turn_at:${sessionKey}`, String(watermarkTs), this.now());
    if (opts?.baselineMemSnap) {
      const nextSnap: Record<string, string> = { ...opts.baselineMemSnap };
      const mutated = new Set(opts.mutatedFiles ?? []);
      for (const file of MEMORY_FILE_NAMES) {
        if (mutated.has(file)) {
          nextSnap[file] = this.memory.read(file);
        }
      }
      this.memorySnapshots.set(sessionKey, nextSnap);
    } else {
      this.memorySnapshots.set(sessionKey, this.captureMemorySnapshot());
    }
    this.selfLedgerIdsBySession.set(sessionKey, new Set(opts?.selfLedgerIds ?? []));
  }

  private async deliverFeishuReplyIfNeeded(
    via: 'web' | 'mac' | 'feishu' | 'routine',
    replyText: string,
    cards: Card[],
    input: { feishuChatId?: string; feishuReplyToMsgId?: string },
  ): Promise<void> {
    if ((via !== 'feishu' && via !== 'routine') || !this.notifier) return;
    try {
      if (this.notifier.sendTwinReply) {
        await this.notifier.sendTwinReply(replyText, {
          chatId: input.feishuChatId,
          replyToMsgId: input.feishuReplyToMsgId,
        });
      }
      for (const card of cards) {
        if (this.pushCardToFeishu) {
          await this.pushCardToFeishu(card, input.feishuChatId);
          continue;
        }
        const latest = this.cards.get(card.thread_key) ?? card;
        if (latest.state !== 'open' || latest.feishu_msg_id) continue;
        if (this.notifier.sendCardToChat) {
          const sent = await this.notifier.sendCardToChat(latest, input.feishuChatId);
          if (sent?.messageId) {
            this.db.setCardFeishuMsgId(latest.thread_key, sent.messageId);
          }
        } else {
          const sent = await this.notifier.sendInterruptCard(latest);
          if (sent?.messageId) {
            this.db.setCardFeishuMsgId(latest.thread_key, sent.messageId);
          }
        }
      }
    } catch {
      // Never fail local Twin turn if Feishu bot outbound push fails
    }
  }

  private consumeInterceptedProposals(filePath: string): SentinelInterceptionRecord[] {
    if (!existsSync(filePath)) return [];
    const records: SentinelInterceptionRecord[] = [];
    try {
      const raw = readFileSync(filePath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as SentinelInterceptionRecord;
          if (parsed && typeof parsed.tool === 'string' && Array.isArray(parsed.args)) {
            records.push(parsed);
            logWarn('sentinel', `Intercepted ${parsed.tool} command`, {
              args: parsed.args.slice(0, 6).join(' '),
              reason: parsed.reason,
            });
          }
        } catch {
          // ignore
        }
      }
    } finally {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // ignore
      }
    }
    return records;
  }

  private tryParseInstantDirectives(
    text: string,
  ): { actions: TwinStructuredAction[]; reply: string } | null {
    // 1. Explicit chat mute / watch directives ONLY when sentence already carries explicit oc_xxx ID
    // (Name-based directives like "以后帮我盯着激励核心群" or "以后大群别烦我" always route through LLM!)
    const chatMatch = text.match(/\b(oc_[A-Za-z0-9_-]+)\b/);
    if (chatMatch?.[1] && /(?:以后|把)?.*?(?:不用提醒|别提醒|静音|忽略|免打扰)/.test(text) && text.length <= 80) {
      const chatId = chatMatch[1];
      const label = this.memory.resolveLabel(chatId);
      return {
        actions: [{ kind: 'chat_tier', chat_id: chatId, tier: 'muted', ...(label ? { label } : {}) }],
        reply: `好，已将群「${label || chatId}」设为静默（0 Token 跳过），写入 CONTACTS.md；可直接在下方 🧠 标签一键撤销。`,
      };
    }
    if (chatMatch?.[1] && /(?:以后|帮我)?.*?(?:盯着|关注|重点看)/.test(text) && text.length <= 80) {
      const chatId = chatMatch[1];
      const label = this.memory.resolveLabel(chatId);
      const isAlert = /告警|报警|SOC/i.test(text);
      return {
        actions: [{ kind: 'chat_tier', chat_id: chatId, tier: isAlert ? 'alert' : 'watched', ...(label ? { label } : {}) }],
        reply: `好，已把「${label || chatId}」加入${isAlert ? '告警盯防群' : ' Tier 1 主动关注圈'}，写入 CONTACTS.md。`,
      };
    }

    // 2. Explicit natural-language routine creation ("每周五下午4点帮我..." / "每天早上9点提醒我...")
    if (/^(?:以后)?(?:每天|每日|每周[一二三四五六日天]|工作日).*?(?:帮我|提醒我|汇总|巡检|检查)/.test(text) && text.length <= 140) {
      const schedule = parseNaturalSchedule(text);
      if (schedule) {
        const instruction = text
          .replace(/^(?:以后)?(?:每天|每日|每周[一二三四五六日天]|工作日)\s*(?:(?:上午|早上|早间|下午|晚上|晚间)?\s*\d{1,2}\s*(?:[:：点时]\s*(?:\d{1,2}\s*分?)?)?)?\s*/, '')
          .trim();
        if (instruction.length >= 4) {
          const slug = `routine-${this.now().toString(36).slice(-5)}`;
          return {
            actions: [
              {
                kind: 'routine_upsert',
                id: slug,
                title: instruction.slice(0, 14),
                schedule,
                instruction,
                silent_empty: true,
              },
            ],
            reply: `已记住这条主动习惯（\`${schedule}\`：${instruction}），写入 \`ROUTINES.md\`，无实质内容时保持安静不刷屏。`,
          };
        }
      }
    }

    // 3. Explicit memory note ("记住：..." / "记一下：...")
    const remMatch = text.match(/^(?:记住|帮我记住|记一下)[:：]\s*(.+)$/);
    if (remMatch?.[1] && remMatch[1].trim().length >= 3 && remMatch[1].trim().length <= 200) {
      const fact = remMatch[1].trim();
      const isStyle = /语气|称呼|回复风格|别用|少用|结尾/.test(fact);
      const targetFile: MemoryFileName = isStyle ? 'SOUL.md' : 'MEMORY.md';
      return {
        actions: [{ kind: 'remember', file: targetFile, bullet: fact }],
        reply: `已写入 \`${targetFile}\`：「${fact}」（支持内联一键撤销）。`,
      };
    }

    return null;
  }

  private buildChangesSinceLastTurn(sessionKey: string): string {
    const rawLast = Number(this.db.getCursor(`twin:last_turn_at:${sessionKey}`) ?? '0');
    const lastTurnAt = Number.isFinite(rawLast) && rawLast > 0 ? rawLast : 0;
    const lines: string[] = [];

    // 1. Recent ledger decisions / executions / undos (excluding previous turn's own memory audit ledger)
    const ignoredSelfIds = this.selfLedgerIdsBySession.get(sessionKey);
    const recentLedger = this.db
      .listLedger(15)
      .filter((l) => {
        if (ignoredSelfIds?.has(l.id)) return false;
        const eventAt = Math.max(l.decided_at ?? 0, l.executed_at ?? 0);
        return lastTurnAt > 0 ? eventAt > lastTurnAt : eventAt > 0;
      })
      .slice(0, 6);
    for (const l of recentLedger) {
      const title =
        (typeof l.receipt?.display_title === 'string' && l.receipt.display_title) ||
        (typeof l.receipt?.summary === 'string' && l.receipt.summary) ||
        l.thread_key;
      lines.push(`- [账本/${l.outcome}] ${title} (choice=${l.choice}, via=${l.via})`);
    }

    // 2. Completed / awaiting_decision / reported background jobs
    const recentJobs = this.db
      .listRecentJobs(lastTurnAt, 10)
      .filter((j) => j.state === 'done' || j.state === 'awaiting_decision' || j.state === 'reported' || j.state === 'cancelled')
      .slice(0, 5);
    for (const j of recentJobs) {
      const jobTitle =
        (typeof j.result?.display_title === 'string' && j.result.display_title) ||
        (typeof j.result?.title === 'string' && j.result.title) ||
        j.thread_key;
      const summary =
        typeof j.result?.summary === 'string'
          ? ` — ${j.result.summary}`
          : typeof j.result?.error === 'string'
            ? ` — 失败: ${j.result.error}`
            : '';
      lines.push(`- [任务/${j.state}] ${jobTitle}${summary}`);
    }

    // 3. Plaintext memory diffs since previous turn (Web edits, style rules, undo reversions, etc.)
    const prevSnap = this.memorySnapshots.get(sessionKey);
    const curSnap = this.captureMemorySnapshot();
    if (prevSnap) {
      for (const file of MEMORY_FILE_NAMES) {
        const before = prevSnap[file] ?? '';
        const after = curSnap[file] ?? '';
        if (before !== after) {
          const diff = computeSimpleLineDiff(before, after);
          const addedStr = diff.added.length ? `新增: ${diff.added.join('；')}` : '';
          const removedStr = diff.removed.length ? `移除: ${diff.removed.join('；')}` : '';
          const detail = [addedStr, removedStr].filter(Boolean).join(' | ') || '内容已修改';
          lines.push(`- [记忆变更/${file}] ${detail.slice(0, 180)}`);
        }
      }
    }

    return lines.join('\n');
  }

  private buildReadCapabilitySummary(): string {
    const caps = this.memory.getReadCapabilities();
    if (!caps) return '飞书读：未自检 | bytedcli 读：未自检';
    return [
      `飞书读（lark-cli --as user）：${caps.feishu_read.ok ? '正常' : '不可用'}（${caps.feishu_read.detail}）`,
      `bytedcli 读：${caps.bytedcli_read.ok ? '正常' : '不可用'}（${caps.bytedcli_read.detail}）`,
    ].join(' | ');
  }

  private buildTurnPrompt(userText: string, isResume: boolean, sessionKey = 'twin:chief'): string {
    const systemTemplatePath = join(this.promptsDir, 'twin.md');
    const systemPrompt = existsSync(systemTemplatePath)
      ? readFileSync(systemTemplatePath, 'utf8').trim()
      : 'You are the user Personal Digital Twin. Reads are free, external writes must be proposed via <twin_action> JSON blocks.';

    const openCards = this.cards
      .list({ channel: ['interrupt', 'decide'], state: ['open'], limit: 10 })
      .map((c) => {
        const extras: string[] = [];
        if (c.detail.alert_service) extras.push(`alert_service=${c.detail.alert_service}`);
        if (c.detail.soc_rule) extras.push(`soc_rule=${c.detail.soc_rule}`);
        if (c.detail.chat_name) extras.push(`chat=${c.detail.chat_name}`);
        if (c.detail.questions?.length) {
          extras.push(`待答问题=${c.detail.questions.map((q) => q.q).join('；').slice(0, 60)}`);
        }
        return `- [${c.thread_key}] (${c.type}/${c.channel}) ${c.lines[0] ?? ''}${extras.length ? ` {${extras.join(', ')}}` : ''}`;
      })
      .join('\n');
    const activeJobs = this.db
      .listActiveJobs(8)
      .map((j) => {
        const label =
          (typeof j.result?.display_title === 'string' && j.result.display_title) ||
          (typeof j.result?.title === 'string' && j.result.title) ||
          `${j.scenario}:${j.thread_key}`;
        return `- [${j.id}] ${label} (state=${j.state}, thread=${j.thread_key})`;
      })
      .join('\n');
    const changesSinceLast = this.buildChangesSinceLastTurn(sessionKey);
    const readCapLine = this.buildReadCapabilitySummary();

    if (isResume) {
      const relevantHits = this.memory
        .search(userText, 6)
        .map((h) => `- (${h.file}:${h.line}) ${h.snippet}`)
        .join('\n');
      return [
        '## 当前实时状态快照',
        `只读通道健康：${readCapLine}`,
        `待拍板卡片:\n${openCards || '(无)'}`,
        `后台运行中任务:\n${activeJobs || '(无)'}`,
        ...(changesSinceLast ? [`## 自上一轮以来的变化\n${changesSinceLast}`] : []),
        ...(relevantHits ? [`关联记忆命中:\n${relevantHits}`] : []),
        '',
        '## 用户最新消息',
        userText,
      ].join('\n');
    }

    return [
      systemPrompt,
      '',
      '## 你的明文记忆库（~/.supamec/memory/）',
      this.memory.buildCompactContext(900),
      '',
      '## 当前实时状态快照',
      `只读通道健康：${readCapLine}`,
      `待拍板卡片:\n${openCards || '(无)'}`,
      `后台运行中任务:\n${activeJobs || '(无)'}`,
      ...(changesSinceLast ? [`## 自上一轮以来的变化\n${changesSinceLast}`] : []),
      '',
      '## 用户消息',
      userText,
    ].join('\n');
  }

  private getActiveLarkProfile(): string {
    return (this.larkProfileProvider?.() ?? this.memory.getIdentity()?.activeProfile ?? '').trim();
  }

  /**
   * P0-2: Deterministic group-name -> `oc_xxx` resolver backed by official
   * `lark-cli im +chat-search` & `+chat-list --as user --json`.
   */
  async resolveChatsByName(query: string): Promise<ResolvedChatCandidate[]> {
    const needle = query.trim();
    if (!needle) return [];
    const byId = new Map<string, ResolvedChatCandidate>();

    const collectFromOutput = (stdout: string, requireSubstring: boolean): void => {
      try {
        const parsed: unknown = JSON.parse(stdout);
        const items = extractLarkItems(parsed);
        const lowerNeedle = needle.toLowerCase();
        for (const item of items) {
          const cid = String(item.chat_id ?? item.open_chat_id ?? item.id ?? '').trim();
          if (!/^oc_/.test(cid)) continue;
          const name = String(item.name ?? item.chat_name ?? item.title ?? '').trim() || cid;
          if (requireSubstring && !name.toLowerCase().includes(lowerNeedle)) continue;
          const memberCountRaw = item.member_count ?? item.user_count;
          const memberCount =
            typeof memberCountRaw === 'number'
              ? memberCountRaw
              : typeof memberCountRaw === 'string' && /^\d+$/.test(memberCountRaw)
                ? Number(memberCountRaw)
                : undefined;
          if (name !== cid) this.memory.registerLabel(cid, name);
          if (!byId.has(cid)) {
            byId.set(cid, { chat_id: cid, name, ...(memberCount !== undefined ? { member_count: memberCount } : {}) });
          }
        }
      } catch {
        // ignore invalid json
      }
    };

    const profile = this.getActiveLarkProfile();
    if (this.cmd) {
      // 1. Official `lark-cli im +chat-search --query <name> --as user --json`
      try {
        const searchArgs = ['im', '+chat-search', '--query', needle, '--as', 'user', '--json'];
        if (profile) searchArgs.push('--profile', profile);
        const res = await this.cmd.run(this.larkCliBin, searchArgs, { timeoutMs: 10_000 });
        if (res.code === 0 && res.stdout.trim()) {
          collectFromOutput(res.stdout, false);
        }
      } catch {
        // fall through to +chat-list
      }

      // 2. Fallback to `+chat-list --types=p2p,group --as user --json` substring filter
      if (byId.size === 0) {
        try {
          const listArgs = ['im', '+chat-list', '--types=p2p,group', '--as', 'user', '--json'];
          if (profile) listArgs.push('--profile', profile);
          const res = await this.cmd.run(this.larkCliBin, listArgs, { timeoutMs: 10_000 });
          if (res.code === 0 && res.stdout.trim()) {
            collectFromOutput(res.stdout, true);
          }
        } catch {
          // ignore
        }
      }
    }

    // 3. Fallback to cached labels in CONTACTS.md / MemoryManager
    if (byId.size === 0) {
      const lowerNeedle = needle.toLowerCase();
      for (const [id, name] of Object.entries(this.memory.getAllLabels())) {
        if (/^oc_/.test(id) && name.toLowerCase().includes(lowerNeedle)) {
          byId.set(id, { chat_id: id, name });
        }
      }
    }

    const candidates = [...byId.values()];
    const exactMatches = candidates.filter((c) => c.name.toLowerCase() === needle.toLowerCase());
    if (exactMatches.length === 1) {
      return exactMatches;
    }
    return candidates;
  }

  private resolveChatDisplayName(chatId?: string, explicitName?: string): string {
    if (explicitName?.trim()) {
      if (chatId?.trim()) this.memory.registerLabel(chatId.trim(), explicitName.trim());
      return explicitName.trim();
    }
    if (chatId?.trim()) {
      const cached = this.memory.resolveLabel(chatId.trim());
      if (cached) return cached;
      if (/^oc_/.test(chatId.trim())) return '飞书会话';
      return chatId.trim();
    }
    return '飞书会话';
  }

  /**
   * P0-2: Infers `alert_service` / `soc_rule` from the most recent SOC alert card or fingerprint
   * when user says "这个告警对应 be-flow 仓".
   */
  private inferRecentAlertContext(): { alert_service?: string; soc_rule?: string } {
    const recentCards = this.cards.list({ limit: 30 });
    for (const c of recentCards) {
      const isSoc = c.detail.scenario === 's2_soc' || c.thread_key.startsWith('soc:');
      if (!isSoc) continue;
      let alertService = c.detail.alert_service?.trim() || undefined;
      let socRule = c.detail.soc_rule?.trim() || undefined;

      const resumePayload = c.detail.resume_after_bind?.payload as Record<string, unknown> | undefined;
      const nestedAlert = (resumePayload?.alert as Record<string, unknown> | undefined) ?? resumePayload;
      if (!alertService && typeof nestedAlert?.service === 'string' && nestedAlert.service.trim()) {
        alertService = nestedAlert.service.trim();
      }
      if (!socRule && typeof nestedAlert?.rule_id === 'string' && nestedAlert.rule_id.trim()) {
        socRule = nestedAlert.rule_id.trim();
      }

      if ((!alertService || !socRule) && c.detail.alert_fp) {
        const fpRow = this.db.getFingerprint(c.detail.alert_fp);
        const fpPayload = fpRow?.payload;
        if (!alertService && typeof fpPayload?.service === 'string' && fpPayload.service.trim()) {
          alertService = fpPayload.service.trim();
        }
        if (!socRule && typeof fpPayload?.rule_id === 'string' && fpPayload.rule_id.trim()) {
          socRule = fpPayload.rule_id.trim();
        }
      }

      if (!alertService || !socRule) {
        const joinedLines = c.lines.join('\n');
        const svcMatch = joinedLines.match(/(?:alert_services|服务|service)\s*[=:：]\s*([A-Za-z0-9_.\-/]+)/i);
        if (!alertService && svcMatch?.[1]) alertService = svcMatch[1].trim();
        const ruleMatch = joinedLines.match(/(?:soc_rules|规则|rule_id)\s*[=:：]\s*([A-Za-z0-9_.*\-/]+)/i);
        if (!socRule && ruleMatch?.[1]) socRule = ruleMatch[1].trim();
      }

      if (alertService || socRule) {
        return { alert_service: alertService, soc_rule: socRule };
      }
    }
    return {};
  }

  private resolveTargetService(query: string): {
    exact?: ServiceConfig;
    candidates: ServiceConfig[];
  } {
    const services = this.callbacks.listServices?.() ?? this.memory.getDiscoveredRepos();
    const needle = query.trim().toLowerCase();
    if (!needle) return { candidates: services };

    const exact = services.find((s) => {
      const repoBase = s.repo.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
      return s.id.toLowerCase() === needle || repoBase === needle;
    });
    if (exact) return { exact, candidates: [exact] };

    const partial = services.filter((s) => {
      const repoBase = s.repo.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
      return (
        s.id.toLowerCase().includes(needle) ||
        repoBase.includes(needle) ||
        (s.match.keywords ?? []).some((k) => k.toLowerCase().includes(needle))
      );
    });
    if (partial.length === 1) return { exact: partial[0], candidates: partial };
    return { candidates: partial };
  }

  private async applyActions(
    actions: TwinStructuredAction[],
    ctx: {
      via: 'web' | 'mac' | 'feishu' | 'routine';
      feishuChatId?: string;
      feishuReplyToMsgId?: string;
      codexThread?: string | null;
      sessionKey?: string;
    },
  ): Promise<{
    cards: Card[];
    spawnedJobs: string[];
    memorySummaries: string[];
    memoryUndoEntries: TwinMemoryUndoEntry[];
    actionNotes: string[];
    quickReplies: string[];
    a2uiCards: A2UICardBlock[];
  }> {
    const createdCards: Card[] = [];
    const spawnedJobs: string[] = [];
    const memorySummaries: string[] = [];
    const memoryUndoEntries: TwinMemoryUndoEntry[] = [];
    const actionNotes: string[] = [];
    const quickReplies: string[] = [];
    const a2uiCards: A2UICardBlock[] = [];
    const origin: JobOrigin = {
      via: ctx.via,
      ...(ctx.feishuChatId ? { chat_id: ctx.feishuChatId } : {}),
      ...(ctx.feishuReplyToMsgId ? { reply_to: ctx.feishuReplyToMsgId } : {}),
    };
    const ledgerVia: DecisionVia =
      ctx.via === 'mac' || ctx.via === 'feishu' ? ctx.via : 'web';

    for (const action of actions) {
      switch (action.kind) {
        case 'propose_reply': {
          if (!action.message_id || !action.draft?.trim()) break;
          const chatName = this.resolveChatDisplayName(action.chat_id, action.chat_name);
          const threadKey = `twin:reply:${action.message_id}`;
          const op: ExecutionOp = {
            op: 'feishu.reply',
            grant_kind: 'feishu.simple_reply',
            target: action.chat_id || action.message_id,
            params: {
              chat_id: action.chat_id,
              message_id: action.message_id,
              text: action.draft.trim(),
            },
          };
          const headlineSuffix =
            action.summary ||
            (action.sender_name ? `回复 ${action.sender_name}` : `回复 ${chatName}`);
          const card = await this.cards.upsert({
            thread_key: threadKey,
            type: 'ready',
            channel: 'decide',
            lines: [
              `【替你回复】${headlineSuffix.slice(0, 32)}`,
              `拟回：${action.draft.trim().slice(0, 80)}`,
              `目标会话：${chatName}`,
              `因为：${(action.why || '分身对话起草').slice(0, 48)}`,
            ],
            buttons: [
              { id: 'send', label: '以我身份发出', primary: true, ops: [op] },
              { id: 'open_detail', label: '改稿', action: 'open_detail' },
              { id: 'dismiss', label: '算了', action: 'dismiss' },
            ],
            codex_thread: ctx.codexThread ?? null,
            detail: {
              chat_id: action.chat_id,
              chat_name: chatName,
              sender_name: action.sender_name,
              display_title: headlineSuffix.slice(0, 36),
              message_id: action.message_id,
              draft: action.draft.trim(),
              original_draft: action.draft.trim(),
              ...(action.chat_id
                ? { freshness: { chat_id: action.chat_id, after_msg_id: action.message_id } }
                : {}),
            },
          });
          if (this.callbacks.tryAutoExecuteWithGrant) {
            await this.callbacks.tryAutoExecuteWithGrant(card);
          }
          createdCards.push(this.cards.get(threadKey) ?? card);
          break;
        }

        case 'propose_send': {
          if (!action.draft?.trim()) break;
          let targetChatId = action.chat_id?.trim() ?? '';
          let targetChatName = action.chat_name?.trim() ?? '';
          if (!targetChatId && targetChatName) {
            const matches = await this.resolveChatsByName(targetChatName);
            if (matches.length === 1) {
              targetChatId = matches[0]!.chat_id;
              targetChatName = matches[0]!.name;
            } else if (matches.length > 1) {
              const top = matches.slice(0, 3);
              actionNotes.push(
                `找到多个匹配「${targetChatName}」的会话：${top.map((m) => `「${m.name}」`).join('、')}，请确认发给哪一个。`,
              );
              quickReplies.push(...top.map((m) => `发到「${m.name}」`));
              break;
            } else {
              actionNotes.push(`未在飞书中找到名为「${targetChatName}」的会话，请确认名称。`);
              break;
            }
          }
          if (!targetChatId) break;
          const displayName = this.resolveChatDisplayName(targetChatId, targetChatName || undefined);
          const threadKey = `twin:send:${targetChatId}:${this.now()}`;
          const op: ExecutionOp = {
            op: 'feishu.send',
            grant_kind: 'feishu.simple_reply',
            target: targetChatId,
            params: {
              chat_id: targetChatId,
              text: action.draft.trim(),
            },
          };
          const card = await this.cards.upsert({
            thread_key: threadKey,
            type: 'ready',
            channel: 'decide',
            lines: [
              `【替你发消息】${(action.summary || displayName).slice(0, 32)}`,
              `正文：${action.draft.trim().slice(0, 80)}`,
              `目标：${displayName}`,
              `因为：${(action.why || '分身对话交办').slice(0, 48)}`,
            ],
            buttons: [
              { id: 'send', label: '确认发出', primary: true, ops: [op] },
              { id: 'open_detail', label: '编辑', action: 'open_detail' },
              { id: 'dismiss', label: '取消', action: 'dismiss' },
            ],
            codex_thread: ctx.codexThread ?? null,
            detail: {
              chat_id: targetChatId,
              chat_name: displayName,
              display_title: (action.summary || `发消息给 ${displayName}`).slice(0, 36),
              draft: action.draft.trim(),
              original_draft: action.draft.trim(),
            },
          });
          createdCards.push(card);
          break;
        }

        case 'propose_todo': {
          if (!action.title?.trim()) break;
          const threadKey = `twin:todo:${this.now()}`;
          const op: ExecutionOp = {
            op: 'todo.create',
            grant_kind: 'todo.create',
            target: 'self',
            params: {
              title: action.title.trim(),
              ...(action.due ? { due: action.due } : {}),
            },
          };
          const card = await this.cards.upsert({
            thread_key: threadKey,
            type: 'ready',
            channel: 'decide',
            lines: [
              `【新建待办】${action.title.trim().slice(0, 36)}`,
              action.due ? `截止：${action.due}` : '截止：未设期限',
              `因为：${(action.why || '分身对话识别出的待办').slice(0, 48)}`,
            ],
            buttons: [
              { id: 'create_todo', label: '创建待办', primary: true, ops: [op] },
              { id: 'dismiss', label: '忽略', action: 'dismiss' },
            ],
            codex_thread: ctx.codexThread ?? null,
            detail: { display_title: `新建待办：${action.title.trim().slice(0, 28)}` },
          });
          if (this.callbacks.tryAutoExecuteWithGrant) {
            await this.callbacks.tryAutoExecuteWithGrant(card);
          }
          createdCards.push(this.cards.get(threadKey) ?? card);
          break;
        }

        case 'spawn_fix': {
          if (action.meego_url && this.callbacks.onSpawnFix) {
            const resolvedSvc = action.service_id
              ? this.resolveTargetService(action.service_id).exact?.id ?? action.service_id
              : undefined;
            const spawned = await this.callbacks.onSpawnFix({
              meego_url: action.meego_url,
              service_id: resolvedSvc,
              origin,
            });
            if (spawned?.job_id) spawnedJobs.push(spawned.job_id);
          }
          break;
        }

        case 'spawn_spec': {
          if (action.title && this.callbacks.onSpawnSpec) {
            const resolvedSvc = action.service_id
              ? this.resolveTargetService(action.service_id).exact?.id ?? action.service_id
              : undefined;
            const spawned = await this.callbacks.onSpawnSpec({
              title: action.title,
              source_url: action.source_url,
              description: action.description,
              service_id: resolvedSvc,
              origin,
            });
            if (spawned?.job_id) spawnedJobs.push(spawned.job_id);
            const c = spawned ? this.cards.get(spawned.thread_key) : null;
            if (c) createdCards.push(c);
          }
          break;
        }

        case 'spawn_steward': {
          if (action.title && this.callbacks.onSpawnSteward) {
            let chatId = action.chat_id?.trim() || undefined;
            let chatName = action.chat_name?.trim() || undefined;
            if (!chatId && chatName) {
              const matches = await this.resolveChatsByName(chatName);
              if (matches.length === 1) {
                chatId = matches[0]!.chat_id;
                chatName = matches[0]!.name;
              }
            }
            const spawned = await this.callbacks.onSpawnSteward({
              title: action.title,
              source_url: action.source_url,
              chat_id: chatId,
              chat_name: chatName,
              description: action.description,
              origin,
            });
            if (spawned?.job_id) spawnedJobs.push(spawned.job_id);
          }
          break;
        }

        case 'remember': {
          const allowed = new Set<MemoryFileName>([
            'SOUL.md',
            'CODING_SOUL.md',
            'USER.md',
            'CONTACTS.md',
            'REPOS.md',
            'ROUTINES.md',
            'MEMORY.md',
          ]);
          const targetFile: MemoryFileName =
            action.file && allowed.has(action.file) ? action.file : 'MEMORY.md';
          const rememberText =
            action.bullet?.trim() ||
            ((action as unknown as Record<string, unknown>).fact as string | undefined)?.trim() ||
            ((action as unknown as Record<string, unknown>).text as string | undefined)?.trim() ||
            '';
          if (rememberText) {
            const res = this.memory.appendBullet(targetFile, rememberText);
            const summary = `${targetFile}: ${rememberText}`;
            memorySummaries.push(summary);
            const undoEntry = this.recordMemoryTraceAndUndo(targetFile, res.previousContent, summary, ledgerVia);
            memoryUndoEntries.push(undoEntry);
          }
          break;
        }

        case 'routine_upsert': {
          if (!action.schedule || !action.instruction?.trim()) break;
          const spec: RoutineSpec = {
            id: action.id?.trim() || `routine-${this.now().toString(36).slice(-5)}`,
            title: action.title?.trim() || action.instruction.trim().slice(0, 14),
            schedule: action.schedule.trim(),
            instruction: action.instruction.trim(),
            enabled: true,
            silentWhenEmpty: action.silent_empty !== false,
          };
          const res = this.memory.upsertRoutine(spec);
          const summary = `主动习惯 [${spec.schedule}] ${spec.title}：${spec.instruction}`;
          memorySummaries.push(summary);
          const undoEntry = this.recordMemoryTraceAndUndo('ROUTINES.md', res.previousContent, summary, ledgerVia);
          memoryUndoEntries.push(undoEntry);
          break;
        }

        case 'routine_remove': {
          if (!action.id?.trim()) break;
          const res = this.memory.removeRoutine(action.id.trim());
          if (res.removed) {
            const summary = `已移除主动习惯：${action.id.trim()}`;
            memorySummaries.push(summary);
            const undoEntry = this.recordMemoryTraceAndUndo('ROUTINES.md', res.previousContent, summary, ledgerVia);
            memoryUndoEntries.push(undoEntry);
          }
          break;
        }

        case 'chat_tier': {
          const explicitId = action.chat_id?.trim() ?? '';
          const rawName = (action.chat_name ?? action.label ?? '').trim();
          const tierLabel =
            action.tier === 'muted'
              ? '静默（0 Token 跳过）'
              : action.tier === 'alert'
                ? '告警盯防群'
                : 'Tier 1 主动盯防';

          if (explicitId && /^oc_/.test(explicitId)) {
            const displayName = rawName || this.memory.resolveLabel(explicitId) || undefined;
            const res = this.memory.setChatTier(explicitId, action.tier, displayName);
            memorySummaries.push(res.summary);
            this.callbacks.onChatTierUpdated?.();
            const undoEntry = this.recordMemoryTraceAndUndo('CONTACTS.md', res.previousContent, res.summary, ledgerVia);
            memoryUndoEntries.push(undoEntry);
            break;
          }

          if (!rawName) break;
          const matches = await this.resolveChatsByName(rawName);
          if (matches.length === 1) {
            const hit = matches[0]!;
            const res = this.memory.setChatTier(hit.chat_id, action.tier, hit.name);
            memorySummaries.push(res.summary);
            this.callbacks.onChatTierUpdated?.();
            const undoEntry = this.recordMemoryTraceAndUndo('CONTACTS.md', res.previousContent, res.summary, ledgerVia);
            memoryUndoEntries.push(undoEntry);
            actionNotes.push(res.summary);
          } else if (matches.length > 1) {
            const top = matches.slice(0, 3);
            const threadKey = `twin:chat_tier:${this.now()}:${randomUUID().slice(0, 5)}`;
            const buttons: CardButton[] = top.map((c, idx) => ({
              id: `pick_${idx}`,
              label: c.name.slice(0, 16),
              primary: idx === 0,
              ops: [
                {
                  op: 'memory.update',
                  params: {
                    file: 'CONTACTS.md',
                    chat_id: c.chat_id,
                    tier: action.tier,
                    label: c.name,
                    summary: `已将群「${c.name}」设为${tierLabel}`,
                  },
                },
              ],
            }));
            const card = await this.cards.upsert({
              thread_key: threadKey,
              type: 'choose',
              channel: 'decide',
              lines: [
                `【确认群聊】匹配到 ${matches.length} 个含「${rawName}」的群`,
                `动作：设为${tierLabel}`,
                `候选：${top.map((c) => `${c.name}${c.member_count ? `(${c.member_count}人)` : ''}`).join(' / ')}`,
                '因为：群名存在多个候选，点一下确认目标群',
              ],
              buttons,
              detail: { display_title: `确认目标群：${rawName}` },
            });
            createdCards.push(card);
            quickReplies.push(...top.map((c) => `选「${c.name}」`));
            actionNotes.push(
              `找到多个匹配「${rawName}」的群：${top.map((c) => `「${c.name}」`).join('、')}，请点卡片按钮确认。`,
            );
          } else {
            actionNotes.push(`未在飞书群列表里找到名为「${rawName}」的群，请确认群名是否准确或你是否已在该群内。`);
          }
          break;
        }

        case 'bind_repo': {
          const targetQuery = (action.service_id ?? action.repo_name ?? '').trim();
          if (!targetQuery) {
            actionNotes.push('未指明要绑定的仓库名称。');
            break;
          }
          const resolved = this.resolveTargetService(targetQuery);
          if (!resolved.exact) {
            if (resolved.candidates.length > 1) {
              const top = resolved.candidates.slice(0, 3);
              const inferred = this.inferRecentAlertContext();
              const matchField: ServiceMatchField =
                action.alert_service || inferred.alert_service
                  ? 'alert_services'
                  : action.soc_rule || inferred.soc_rule
                    ? 'soc_rules'
                    : action.meego_module
                      ? 'meego_modules'
                      : 'keywords';
              const matchVal =
                action.alert_service ||
                inferred.alert_service ||
                action.soc_rule ||
                inferred.soc_rule ||
                action.meego_module ||
                action.keyword ||
                targetQuery;
              const card = await this.cards.upsert({
                thread_key: `twin:bind_repo:${this.now()}:${randomUUID().slice(0, 5)}`,
                type: 'choose',
                channel: 'decide',
                lines: [
                  `【确认仓库】匹配到 ${resolved.candidates.length} 个近似仓库`,
                  `绑定项：${matchField} = ${matchVal}`,
                  `候选：${top.map((s) => s.id).join(' / ')}`,
                  '因为：仓库名存在多个候选，请点选确认',
                ],
                buttons: top.map((s, idx) => ({
                  id: `bind_${s.id}`,
                  label: s.id,
                  primary: idx === 0,
                  ops: [
                    {
                      op: 'config.bind_repo',
                      target: s.id,
                      params: { service_id: s.id, field: matchField, value: matchVal },
                    },
                  ],
                })),
                detail: { display_title: `确认绑定仓库：${targetQuery}` },
              });
              createdCards.push(card);
              actionNotes.push(`匹配到多个仓库（${top.map((s) => s.id).join('、')}），请点选确认。`);
            } else {
              const known = (this.callbacks.listServices?.() ?? this.memory.getDiscoveredRepos())
                .map((s) => s.id)
                .slice(0, 8)
                .join('、');
              actionNotes.push(
                `未找到名为「${targetQuery}」的本地仓库${known ? `（当前已发现：${known}）` : ''}。`,
              );
            }
            break;
          }

          const svc = resolved.exact;
          let alertService = action.alert_service?.trim() || undefined;
          let socRule = action.soc_rule?.trim() || undefined;
          const meegoModule = action.meego_module?.trim() || undefined;
          const keyword = action.keyword?.trim() || undefined;
          let chatId = action.chat_id?.trim() || undefined;
          let chatName = action.chat_name?.trim() || undefined;

          if (!chatId && chatName) {
            const cMatches = await this.resolveChatsByName(chatName);
            if (cMatches.length === 1) {
              chatId = cMatches[0]!.chat_id;
              chatName = cMatches[0]!.name;
            }
          }

          // Auto-fill from most recent SOC alert card when user says "这个告警对应 xxx 仓"
          if (!alertService && !socRule && !meegoModule && !keyword) {
            const inferred = this.inferRecentAlertContext();
            alertService = inferred.alert_service;
            socRule = inferred.soc_rule;
          }

          if (!alertService && !socRule && !meegoModule && !keyword && !chatId) {
            actionNotes.push(
              `未找到可绑定的告警服务、规则或群聊上下文，请补充要把哪个告警服务、模块或群聊绑定到仓库「${svc.id}」。`,
            );
            break;
          }

          const extraUndo: UndoDescriptor[] = [];
          if (this.callbacks.onBindRepo) {
            const bound = await this.callbacks.onBindRepo({
              service_id: svc.id,
              alert_service: alertService,
              soc_rule: socRule,
              meego_module: meegoModule,
              keyword,
              chat_id: chatId,
              chat_name: chatName,
            });
            for (const item of bound.boundFields) {
              extraUndo.push({
                op: 'config.bind_repo',
                params: { service_id: svc.id, field: item.field, value: item.value },
                receipt: { service_id: svc.id, field: item.field, value: item.value },
              });
            }
          }

          const memRes = this.memory.recordRepoBinding({
            serviceId: svc.id,
            alertService,
            socRule,
            meegoModule,
            keyword,
            chatId,
            chatName,
          });
          memorySummaries.push(memRes.summary);
          const undoEntry = this.recordMemoryTraceAndUndo(
            'REPOS.md',
            memRes.previousContent,
            memRes.summary,
            ledgerVia,
            extraUndo,
          );
          memoryUndoEntries.push(undoEntry);
          actionNotes.push(`${memRes.summary}，S2 路由已实时生效。`);
          break;
        }

        case 'answer_card': {
          if (!action.text?.trim()) break;
          if (this.callbacks.onAnswerCard) {
            const ansRes = await this.callbacks.onAnswerCard({
              thread_key: action.thread_key?.trim() || undefined,
              text: action.text.trim(),
              choice: action.choice?.trim() || undefined,
              via: ctx.via,
            });
            if (ansRes.card) createdCards.push(ansRes.card);
            if (ansRes.summary) actionNotes.push(ansRes.summary);
            else if (!ansRes.ok && ansRes.error) actionNotes.push(`答复推进失败：${ansRes.error}`);
          }
          break;
        }

        case 'propose_matter': {
          if (!this.delegation || !action.draft_text?.trim()) break;
          const originKey = action.origin_session_key?.trim() || ctx.sessionKey || 'chief';
          const originSess = this.db.getSession(originKey);
          const matterKind = action.matter_kind ?? 'reply';
          let explicitOps: ExecutionOp[] | undefined;
          if ((matterKind === 'git_pr' || matterKind === 'codex_worktree') && originSess) {
            explicitOps = await this.buildGitDraftPrOpsForSession(
              originSess,
              action.title?.trim() || `Draft PR · ${originSess.title}`,
              action.draft_text.trim(),
            );
          }
          const { matter } = await this.delegation.createOrUpdateMatter({
            origin_session_key: originKey,
            origin_title: action.origin_title?.trim() || originSess?.title || originKey,
            anchor_msg_id: action.anchor_msg_id?.trim() || null,
            kind: matterKind,
            category: action.category ?? (matterKind === 'git_pr' ? 'sensitive' : 'fact'),
            priority: action.priority ?? 'briefing',
            title: action.title?.trim() || '待确认草稿',
            judgment: action.judgment?.trim() || '分身已拟好草稿',
            confidence: typeof action.confidence === 'number' ? action.confidence : 0.85,
            draft_text: action.draft_text.trim(),
            evidence: Array.isArray(action.evidence) ? action.evidence : [],
            ...(explicitOps && explicitOps.length > 0 ? { ops: explicitOps } : {}),
            sender_id: action.sender_id,
            sender_name: action.sender_name,
          });
          actionNotes.push(
            matter.status === 'sent'
              ? `已按全权委托自动发出（${matter.title}）`
              : matter.status === 'delayed_countdown'
                ? `已进入 60s 延时代发倒计时（${matter.title}）`
                : `已生成幽灵草稿待你确认（${matter.title}）`,
          );
          break;
        }

        case 'set_delegation': {
          if (!this.delegation || !action.scope_target?.trim()) break;
          const rule = this.delegation.upsertRule({
            scope_type: action.scope_type,
            scope_target: action.scope_target.trim(),
            category: action.category ?? null,
            mode: action.mode,
            delay_seconds: action.delay_seconds,
            label: action.label,
          });
          actionNotes.push(`已更新委托策略：${rule.label}（${rule.mode}）`);
          break;
        }

        case 'spawn_codex_worktree': {
          if (!action.prompt?.trim()) break;
          const opened = await this.openOrCreateSession({
            kind: 'codex',
            query: action.repo_name,
            repo_path: action.repo_path,
            title: action.title,
            prompt: action.prompt,
            create_worktree: true,
          });
          if (opened.ok && opened.session) {
            actionNotes.push(`已为你开启隔离 Worktree 研发会话「${opened.session.title}」并开始分析。`);
          }
          break;
        }

        case 'create_watcher': {
          if (!this.autonomy || !action.title?.trim()) break;
          let targetChatId = action.target_chat_id?.trim() || null;
          let targetSenderName = action.target_sender_name?.trim() || action.target_chat_name?.trim() || null;
          if (!targetChatId && action.target_chat_name?.trim()) {
            const matches = await this.resolveChatsByName(action.target_chat_name.trim());
            if (matches[0]) {
              targetChatId = matches[0].chat_id;
              targetSenderName = targetSenderName || matches[0].name;
            }
          }
          const deadlineAt =
            typeof action.deadline_hours === 'number' && action.deadline_hours > 0
              ? this.now() + Math.round(action.deadline_hours * 3_600_000)
              : null;
          const { watcher } = this.autonomy.createWatcher(
            {
              title: action.title.trim(),
              origin: 'user_explicit',
              source_kind: action.source_kind ?? 'feishu',
              target_chat_id: targetChatId,
              target_sender_id: action.target_sender_id?.trim() || null,
              target_sender_name: targetSenderName,
              match_keywords: Array.isArray(action.match_keywords) ? action.match_keywords : [],
              condition_desc: action.condition_desc?.trim() || action.title.trim(),
              on_match_action: action.on_match_action ?? 'notify',
              action_prompt: action.action_prompt?.trim() || null,
              route_session_key: action.route_session_key?.trim() || ctx.sessionKey || 'chief',
              deadline_at: deadlineAt,
            },
            { postCardToSession: false },
          );
          a2uiCards.push(buildWatcherCreatedA2UICard(watcher));
          actionNotes.push(`🔭 已建立动态盯盘「${watcher.title}」（已同步写入 WATCHERS.md）。`);
          break;
        }

        case 'manage_watcher': {
          if (!this.autonomy || !action.watcher_id?.trim()) break;
          const res = this.autonomy.manageWatcher(action.watcher_id.trim(), action.op);
          if (res.ok) {
            actionNotes.push(`🔭 已更新盯盘 ${action.watcher_id} 状态（${action.op}）。`);
          }
          break;
        }

        case 'enable_connector': {
          if (!this.funnel || !action.connector_kind) break;
          const cfg: Record<string, unknown> = { ...(action.config ?? {}) };
          if (action.command?.trim()) cfg.command = action.command.trim();
          try {
            const conn = this.funnel.connectors.enableByKind(action.connector_kind, {
              name: action.name?.trim(),
              config: Object.keys(cfg).length > 0 ? cfg : undefined,
              base_interval_s: action.base_interval_s,
              route_session_key: action.route_session_key?.trim() || ctx.sessionKey || 'chief',
            });
            a2uiCards.push(buildConnectorAddedA2UICard(conn));
            actionNotes.push(`📡 已开启平台观察器「${conn.name}」（自适应增量轮询，零刷屏）。`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            actionNotes.push(`⚠️ 无法开启观察器（${action.connector_kind}）：${msg}`);
          }
          break;
        }

        case 'tune_autonomy': {
          if (!this.autonomy || !action.scope_hint?.trim()) break;
          const { rule } = this.autonomy.tuneRule({
            direction: action.direction,
            scope_hint: action.scope_hint.trim(),
            target_chat_id: action.target_chat_id ?? null,
            target_sender_id: action.target_sender_id ?? null,
            target_sender_name: action.target_sender_name ?? null,
            category: action.category ?? null,
            keywords: action.keywords ?? [],
            description: action.description,
            source: 'chat_instruction',
          });
          actionNotes.push(`已更新行事准则并写入 AUTONOMY.md：${rule.description}`);
          break;
        }

        case 'ingest_knowledge': {
          if (!this.knowledge || !action.input?.trim()) break;
          const ingested = await this.knowledge.ingest({
            input: action.input.trim(),
            note: action.note,
            title: action.title,
            session_key: ctx.sessionKey,
          });
          a2uiCards.push(ingested.a2uiCard);
          actionNotes.push(
            `🧠 已将「${ingested.source.title}」沉淀进 PageIndex 记忆树（${ingested.source.node_count} 个节点）与 LLM Wiki。`,
          );
          break;
        }

        case 'spawn_topic_session': {
          if (!action.title?.trim()) break;
          const topicSess = this.spawnTopicSession({
            title: action.title.trim(),
            summary: action.summary,
            chat_id: action.chat_id,
            keywords: action.keywords,
            service_ids: action.service_ids,
          });
          actionNotes.push(`📂 已创建独立项目 Session「${topicSess.title}」（${topicSess.session_key}）。`);
          break;
        }
      }
    }

    return {
      cards: createdCards,
      spawnedJobs,
      memorySummaries,
      memoryUndoEntries,
      actionNotes,
      quickReplies,
      a2uiCards,
    };
  }

  // ─── Ghost Lark 2.0 Unified Session-First Cognitive Engine ───

  private loadPromptFile(fileName: string, fallback: string): string {
    const p = join(this.promptsDir, fileName);
    try {
      if (existsSync(p)) return readFileSync(p, 'utf8');
    } catch {
      // ignore
    }
    return fallback;
  }

  private async detectDefaultBaseBranch(repoPath: string): Promise<string> {
    if (!this.cmd) return this.baseBranch;
    try {
      const sym = await this.cmd.run(
        'git',
        ['-C', repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
        { timeoutMs: 3_000 },
      );
      if (sym.code === 0 && sym.stdout.trim()) {
        const clean = sym.stdout.trim().replace(/^origin\//, '');
        if (clean) return clean;
      }
    } catch {
      // ignore
    }
    try {
      const cur = await this.cmd.run(
        'git',
        ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
        { timeoutMs: 3_000 },
      );
      const b = cur.code === 0 ? cur.stdout.trim() : '';
      if (b && b !== 'HEAD') return b;
    } catch {
      // ignore
    }
    for (const candidate of [this.baseBranch, 'main', 'master']) {
      try {
        const chk = await this.cmd.run(
          'git',
          ['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${candidate}`],
          { timeoutMs: 2_000 },
        );
        if (chk.code === 0) return candidate;
      } catch {
        // ignore
      }
    }
    return this.baseBranch;
  }

  private async buildGitDraftPrOpsForSession(
    session: SessionSummary,
    title: string,
    body: string,
  ): Promise<ExecutionOp[]> {
    const worktreePath =
      typeof session.metadata?.cwd === 'string' && session.metadata.cwd.trim()
        ? session.metadata.cwd.trim()
        : '';
    const repoPath =
      typeof session.metadata?.repo_path === 'string' && session.metadata.repo_path.trim()
        ? session.metadata.repo_path.trim()
        : worktreePath;
    const branch =
      typeof session.metadata?.branch === 'string' && session.metadata.branch.trim()
        ? session.metadata.branch.trim()
        : '';
    const baseBranch =
      typeof session.metadata?.base_branch === 'string' && session.metadata.base_branch.trim()
        ? session.metadata.base_branch.trim()
        : this.baseBranch;
    if (!worktreePath || !branch || !this.worktree || session.subkind !== 'twin_worktree') {
      return [];
    }
    try {
      const headSha = await this.worktree.headSha(worktreePath);
      if (!headSha) return [];
      return [
        {
          op: 'git.draft_pr',
          target: branch,
          params: {
            worktree_path: worktreePath,
            repo_path: repoPath,
            branch,
            base_branch: baseBranch,
            head_sha: headSha,
            title,
            body,
          },
        },
      ];
    } catch {
      return [];
    }
  }

  /**
   * Lists all available local work code repositories (learned GBrain work repos + REPOS.md + configured services)
   * for inline multi-repo selection in the Case Workbench (`🔍 派 Agent 查原因`).
   */
  listAvailableInvestigationRepos(): Array<{
    name: string;
    path: string;
    learned: boolean;
    keywords: string[];
    source_id?: string;
    title?: string;
    summary?: string;
  }> {
    const byPath = new Map<
      string,
      {
        name: string;
        path: string;
        learned: boolean;
        keywords: string[];
        source_id?: string;
        title?: string;
        summary?: string;
      }
    >();

    const learnedRepos = this.db
      .listKnowledgeSources(100)
      .filter((s) => s.local_path && existsSync(s.local_path) && (s.scope ?? 'work') === 'work');
    for (const src of learnedRepos) {
      const lp = src.local_path!;
      byPath.set(lp, {
        name: basename(lp),
        path: lp,
        learned: true,
        keywords: src.tags ?? [],
        source_id: src.id,
        title: src.title,
        summary: src.summary,
      });
    }

    const addService = (repoPath: string, keywords: string[] = []) => {
      const expanded = expandHome(repoPath);
      if (!expanded || !existsSync(expanded)) return;
      if (byPath.has(expanded)) return;
      byPath.set(expanded, {
        name: basename(expanded),
        path: expanded,
        learned: false,
        keywords,
      });
    };

    for (const svc of this.callbacks.listServices?.() ?? []) {
      addService(svc.repo, svc.match?.keywords ?? []);
    }
    for (const svc of this.memory.getDiscoveredRepos()) {
      addService(svc.repo, svc.match?.keywords ?? []);
    }
    const reposMd = this.memory.read('REPOS.md');
    for (const line of reposMd.split(/\r?\n/)) {
      const repoMatch = line.match(/\brepo=([^\s|]+)/) ?? line.match(/\(([/~][^)\s]+)\)/);
      if (!repoMatch?.[1]) continue;
      const kwMatch = line.match(/\bkeywords=([^|\n]+)/);
      const kws = kwMatch?.[1]
        ? kwMatch[1].split(',').map((k) => k.trim()).filter(Boolean)
        : [];
      addService(repoMatch[1].trim(), kws);
    }

    return [...byPath.values()].sort((a, b) => {
      if (a.learned !== b.learned) return a.learned ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * Computes Case-Centric default action mode (`investigate` vs `reply`), auto-matched local repos,
   * and a pre-filled 1-line investigation goal so technical/uncertain issues default to
   * `🔍 派 Agent 查原因（不发消息）` rather than forcing an immediate Feishu reply!
   */
  private inferCaseActionDefaults(opts: {
    contextText: string;
    title: string;
    judgment: string;
    followUpPlan: MatterPlanStep[];
    evidence?: MatterEvidence[];
  }): {
    recommended_action: MatterActionMode;
    investigation_repos: string[];
    investigation_goal: string | null;
  } {
    const worktreeStep = opts.followUpPlan.find((s) => s.kind === 'investigate_worktree');
    const evidenceItems = opts.evidence ?? [];
    const citedSourceIds = new Set(
      evidenceItems.map((e) => e.source_id).filter((x): x is string => Boolean(x)),
    );
    const evidenceTextLow = evidenceItems
      .map((e) => `${e.title ?? ''} ${e.snippet ?? ''} ${e.url ?? ''}`)
      .join(' ')
      .toLowerCase();
    const combined = `${opts.title} ${opts.judgment} ${opts.contextText} ${evidenceTextLow}`;
    const combinedLow = combined.toLowerCase();

    const isTechOrUncertain =
      Boolean(worktreeStep) ||
      /为什么|进不去|打不开|转圈|报错|白屏|崩溃|异常|排查|根因|定位|抓包|日志|端上|安卓|android|\bios\b|\bppe\b|多机房|华北|代码|ugflow|息流|lynx|\btcc\b|权限|配置|待核实|还不能确定|卡点|不生效|接口|超时|拆包|上传|原包/i.test(
        combined,
      );

    const avail = this.listAvailableInvestigationRepos();
    const stepRepo = typeof worktreeStep?.params?.repo_name === 'string' ? worktreeStep.params.repo_name.trim() : '';
    const isUgflowTopic = /ugflow|息流|剧本|参与码|lynx|活动页|lr_enter|joininlr/i.test(combinedLow);

    const scored: Array<{ name: string; score: number }> = [];
    for (const r of avail) {
      let score = 0;
      const nameLow = r.name.toLowerCase();
      if (stepRepo && stepRepo.toLowerCase() === nameLow) score += 500;
      if (r.source_id && citedSourceIds.has(r.source_id)) score += 300;
      if (nameLow.length >= 3 && evidenceTextLow.includes(nameLow)) score += 180;
      if (isUgflowTopic && nameLow.includes('ugflow')) score += 100;
      if (nameLow.length >= 4 && combinedLow.includes(nameLow)) score += 120;
      for (const kw of r.keywords) {
        const k = kw.toLowerCase().trim();
        if (k.length >= 3 && combinedLow.includes(k)) score += 25;
      }
      if (r.title) {
        for (const tok of r.title.toLowerCase().split(/[\s|,/()（）[\]-]+/).filter((t) => t.length >= 4)) {
          if (tok !== 'monorepo' && tok !== 'platform' && combinedLow.includes(tok)) score += 20;
        }
      }
      if (score > 0) {
        scored.push({ name: r.name, score });
      }
    }
    scored.sort((a, b) => b.score - a.score);

    const matchedNames = new Set<string>();
    if (stepRepo && !scored.some((s) => s.name.toLowerCase() === stepRepo.toLowerCase())) {
      matchedNames.add(stepRepo);
    }
    for (const s of scored) {
      matchedNames.add(s.name);
    }
    if (matchedNames.size === 0 && isTechOrUncertain) {
      for (const r of avail.filter((x) => x.learned).slice(0, 2)) {
        matchedNames.add(r.name);
      }
    }

    const stepPrompt = typeof worktreeStep?.params?.prompt === 'string' ? worktreeStep.params.prompt.trim() : '';
    const goal =
      stepPrompt ||
      (isTechOrUncertain
        ? `只读排查「${opts.title}」的源码路径、报错/卡点分支与真实根因，给出带文件行号的结论`
        : null);

    return {
      recommended_action: isTechOrUncertain ? 'investigate' : 'reply',
      investigation_repos: [...matchedNames].slice(0, 4),
      investigation_goal: goal,
    };
  }

  private buildAuthorizedCodeReposBlock(contextText: string): string {
    const lines: string[] = [];
    const seenPaths = new Set<string>();
    const ctxLow = contextText.toLowerCase();

    // 1. Always surface user-approved / learned local code repos from GBrain (`knowledge_sources`)
    const learnedRepos = this.db
      .listKnowledgeSources(80)
      .filter((s) => s.local_path && existsSync(s.local_path) && (s.scope ?? 'work') === 'work');
    const learnedPrefixes = new Set<string>();
    for (const src of learnedRepos) {
      const lp = src.local_path!;
      if (seenPaths.has(lp)) continue;
      seenPaths.add(lp);
      const repoName = basename(lp).toLowerCase();
      const prefix = repoName.split(/[-_]/)[0];
      if (prefix && prefix.length >= 4) learnedPrefixes.add(prefix);
      lines.push(`- \`${lp}\`（已学习工作仓：${src.title.slice(0, 60)}）`);
    }

    // 2. Also surface sibling/topic-matched local work repos (e.g. ugflow_lynx, ugflow-mcp)
    const discovered = this.memory.getDiscoveredRepos();
    const isXiliuOrUgflow = /ugflow|息流|剧本|参与码|lynx|活动页/i.test(ctxLow);
    for (const svc of discovered) {
      const rp = svc.repo;
      if (!rp || seenPaths.has(rp) || !existsSync(rp)) continue;
      const nameLow = basename(rp).toLowerCase();
      const prefix = nameLow.split(/[-_]/)[0] ?? '';
      const matchedByLearnedFamily = prefix.length >= 4 && learnedPrefixes.has(prefix);
      const matchedByTopic =
        (isXiliuOrUgflow && nameLow.includes('ugflow')) ||
        (nameLow.length >= 4 && ctxLow.includes(nameLow)) ||
        (svc.match.keywords ?? []).some((k) => k.length >= 4 && ctxLow.includes(k.toLowerCase()));
      if (matchedByLearnedFamily || matchedByTopic) {
        seenPaths.add(rp);
        lines.push(`- \`${rp}\`（本地相关工作仓，可用 rg / sed / git 只读检索源码）`);
      }
    }

    if (lines.length === 0) return '';
    return [
      '## 已授权本地工作代码仓（遇到技术/端上/配置问题，优先直接用 rg / sed / git 只读查真实源码！）',
      ...lines.slice(0, 12),
    ].join('\n');
  }

  /**
   * Serializes Codex turns sharing the same canonical session key (`lark:<chat_id>`, etc.)
   * so concurrent incoming messages, watcher hits, rethinks, and drawer whispers never race
   * on the same persistent thread or lose the newly persisted `thread_id`.
   */
  private withChatTurnLock<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chatTurnQueues.get(sessionKey) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked = cleanup.finally(() => {
      if (this.chatTurnQueues.get(sessionKey) === tracked) {
        this.chatTurnQueues.delete(sessionKey);
      }
    });
    this.chatTurnQueues.set(sessionKey, tracked);
    return run;
  }

  /**
   * Resolves the canonical persistent Codex `thread_id` shared by ALL interactions on a
   * session (`lark:<chat_id>` incoming triage, watcher investigation, rethink, and drawer whispers).
   * Automatically rotates cleanly after 24h idle or 24 continuous turns to prevent context bloat.
   */
  private resolveSessionThread(session: SessionSummary): {
    threadId: string | null;
    isContinuation: boolean;
    turns: number;
    lastTurnAt: number;
    rotatedReason?: 'idle_ttl' | 'max_turns';
  } {
    const latest = this.db.getSession(session.session_key) ?? session;
    const rawThreadId =
      (typeof latest.metadata?.thread_id === 'string' && latest.metadata.thread_id.trim()) ||
      this.db.getCursor(`session:codex_thread:${latest.session_key}`) ||
      null;
    const turns =
      typeof latest.metadata?.thread_turns === 'number' && Number.isFinite(latest.metadata.thread_turns)
        ? Math.max(0, Math.floor(latest.metadata.thread_turns))
        : 0;
    const lastTurnAt =
      typeof latest.metadata?.thread_updated_at === 'number' && Number.isFinite(latest.metadata.thread_updated_at)
        ? latest.metadata.thread_updated_at
        : 0;

    if (!rawThreadId) {
      return { threadId: null, isContinuation: false, turns: 0, lastTurnAt: 0 };
    }
    if (lastTurnAt > 0 && this.now() - lastTurnAt > TwinAgent.SESSION_THREAD_IDLE_TTL_MS) {
      return {
        threadId: null,
        isContinuation: false,
        turns: 0,
        lastTurnAt: 0,
        rotatedReason: 'idle_ttl',
      };
    }
    if (turns >= TwinAgent.SESSION_THREAD_MAX_TURNS) {
      return {
        threadId: null,
        isContinuation: false,
        turns: 0,
        lastTurnAt: 0,
        rotatedReason: 'max_turns',
      };
    }
    return {
      threadId: rawThreadId,
      isContinuation: true,
      turns,
      lastTurnAt,
    };
  }

  /**
   * Persists the shared per-session Codex `thread_id` + turn counter to BOTH cursor store
   * and `sessions.metadata` (without altering unread counts or activity timestamps).
   */
  private persistSessionThread(
    sessionKey: string,
    threadId: string | null,
    prevTurns: number,
    opts?: { lastMessageAt?: number },
  ): void {
    const cleanId = threadId?.trim();
    if (!cleanId) return;
    const ts = this.now();
    this.db.setCursor(`session:codex_thread:${sessionKey}`, cleanId, ts);
    if (this.db.getSession(sessionKey)) {
      this.db.upsertSession(
        {
          session_key: sessionKey,
          metadata: {
            thread_id: cleanId,
            thread_turns: prevTurns + 1,
            thread_updated_at: ts,
            ...(opts?.lastMessageAt ? { thread_last_msg_at: opts.lastMessageAt } : {}),
          },
        },
        ts,
      );
    }
  }

  /**
   * Unified Codex runner for any persistent per-chat / per-session turn.
   * Reuses `threadId` via `thread/resume` (app-server) or `codex exec resume` (fallback)
   * and automatically falls back to a fresh thread with `fallbackFreshPrompt` if resume fails.
   */
  /**
   * v8.0: Collects recently downloaded Feishu screenshot / rich-text image paths (`rich_meta.local_images`)
   * from this session so Codex receives them as native multimodal `localImage` inputs!
   */
  collectRecentSessionImages(sessionKey: string, maxImages = 4): string[] {
    const msgs = this.db.listSessionMessages(sessionKey, 16);
    const paths: string[] = [];
    const seen = new Set<string>();
    for (let i = msgs.length - 1; i >= 0 && paths.length < maxImages; i--) {
      const imgs = msgs[i]?.rich_meta?.local_images;
      if (!Array.isArray(imgs)) continue;
      for (const p of imgs) {
        if (typeof p === 'string' && p.trim() && !seen.has(p) && existsSync(p)) {
          seen.add(p);
          paths.push(p);
          if (paths.length >= maxImages) break;
        }
      }
    }
    return paths.reverse();
  }

  /**
   * Backfills local image downloads for recent session messages that have `image_keys`
   * in `rich_meta` (or `[Image: img_...]` in content) but haven't been downloaded yet.
   * Uses `lark-cli im +messages-resources-download --output <relative>` inside `<stateDir>/media`.
   */
  async ensureSessionImagesDownloaded(sessionKey: string, maxImages = 4): Promise<string[]> {
    const existing = this.collectRecentSessionImages(sessionKey, maxImages);
    if (existing.length >= maxImages || !this.cmd || !sessionKey.startsWith('lark:')) {
      return existing;
    }
    const mediaDir = join(this.stateDir, 'media');
    try {
      mkdirSync(mediaDir, { recursive: true });
    } catch {
      return existing;
    }

    const msgs = this.db.listSessionMessages(sessionKey, 12);
    const seenPaths = new Set<string>(existing);
    const out = [...existing];
    const IMG_KEY_RE = /\bimg_(?:v\d+_)?[A-Za-z0-9_-]{8,}\b/g;

    for (let i = msgs.length - 1; i >= 0 && out.length < maxImages; i--) {
      const m = msgs[i];
      if (!m || !m.ext_id || !m.ext_id.startsWith('om_')) continue;
      const keySet = new Set<string>(Array.isArray(m.rich_meta?.image_keys) ? m.rich_meta.image_keys : []);
      for (const match of (m.content || '').matchAll(IMG_KEY_RE)) {
        if (match[0]) keySet.add(match[0]);
      }
      if (keySet.size === 0) continue;

      const downloadedForMsg = new Set<string>(
        Array.isArray(m.rich_meta?.local_images) ? m.rich_meta.local_images.filter((p) => p && existsSync(p)) : [],
      );
      let mutated = false;
      for (const key of keySet) {
        if (out.length >= maxImages) break;
        const safeKey = key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
        const fileName = `${safeKey}.png`;
        const destPath = join(mediaDir, fileName);
        if (!existsSync(destPath)) {
          try {
            const res = await this.cmd.run(
              'lark-cli',
              [
                'im',
                '+messages-resources-download',
                '--message-id',
                m.ext_id,
                '--file-key',
                key,
                '--type',
                'image',
                '--output',
                fileName,
                '--as',
                'user',
              ],
              { cwd: mediaDir, timeoutMs: 12_000 },
            );
            if (res.code !== 0 || !existsSync(destPath)) {
              logWarn('vision', 'On-demand Feishu image download failed', {
                sessionKey,
                messageId: m.ext_id,
                fileKey: key,
                code: res.code,
                stderr: res.stderr.slice(0, 200),
              });
              continue;
            }
            logInfo('vision', 'Downloaded Feishu image on demand', {
              sessionKey,
              fileKey: key,
              destPath,
            });
          } catch (err) {
            logWarn('vision', 'On-demand Feishu image download threw', {
              sessionKey,
              fileKey: key,
              ...formatErrorMeta(err),
            });
            continue;
          }
        }
        if (existsSync(destPath)) {
          if (!downloadedForMsg.has(destPath)) {
            downloadedForMsg.add(destPath);
            mutated = true;
          }
          if (!seenPaths.has(destPath)) {
            seenPaths.add(destPath);
            out.push(destPath);
          }
        }
      }
      if (mutated) {
        this.db.upsertSessionMessage({
          session_key: m.session_key,
          ext_id: m.ext_id,
          role: m.role,
          sender_id: m.sender_id ?? undefined,
          sender_name: m.sender_name ?? undefined,
          reply_to_ext_id: m.reply_to_ext_id ?? undefined,
          content: m.content,
          rich_meta: {
            ...m.rich_meta,
            image_keys: [...keySet],
            local_images: [...downloadedForMsg],
          },
          created_at: m.created_at,
        });
      }
    }
    return out;
  }

  private async runSessionCodexTurn(opts: {
    sessionKey: string;
    sessionTitle: string;
    prompt: string;
    fallbackFreshPrompt?: string;
    developerInstructions?: string;
    userText?: string;
    cwd: string;
    imagePaths?: string[];
    sandboxMode: 'read-only' | 'workspace-write';
    networkAccess?: boolean;
    threadId: string | null;
    effort?: string;
    taskKind?: 'triage' | 'chat' | 'investigate' | 'code' | 'meeting' | 'briefing' | 'routine';
    env?: Record<string, string | undefined>;
    persistThread?: boolean;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    rawText: string;
    threadId: string | null;
    turnId: string;
    traceSummary: string;
    interrupted: boolean;
    error?: string;
  }> {
    if (this.appServer) {
      const runRes = await this.appServer.runTurn({
        sessionKey: opts.sessionKey,
        sessionTitle: opts.sessionTitle,
        prompt: opts.prompt,
        fallbackFreshPrompt: opts.fallbackFreshPrompt,
        developerInstructions: opts.developerInstructions,
        userText: opts.userText,
        cwd: opts.cwd,
        ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
        sandboxMode: opts.sandboxMode,
        threadId: opts.threadId,
        persistThread: opts.persistThread ?? true,
        effort: opts.effort,
        taskKind: opts.taskKind,
        env: opts.env,
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      });
      return {
        ok: runRes.ok,
        rawText: runRes.rawText,
        threadId: runRes.threadId ?? opts.threadId,
        turnId: runRes.turnId,
        traceSummary: runRes.traceSummary,
        interrupted: Boolean(runRes.interrupted),
        error: runRes.error,
      };
    }

    const turnId = `turn_${randomUUID().slice(0, 10)}`;
    const networkAccess = opts.networkAccess ?? true;
    const ephemeralFlag = opts.persistThread === false ? undefined : false;

    let legacy = opts.threadId
      ? await this.codex.resume({
          threadId: opts.threadId,
          cwd: opts.cwd,
          sandbox: opts.sandboxMode,
          networkAccess,
          prompt: opts.prompt,
          ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
          ...(opts.timeoutMs ? { stallTimeoutMs: opts.timeoutMs } : {}),
          skipGitRepoCheck: true,
          disableRetry: true,
          env: opts.env,
        })
      : await this.codex.exec({
          cwd: opts.cwd,
          sandbox: opts.sandboxMode,
          networkAccess,
          prompt: opts.fallbackFreshPrompt ?? opts.prompt,
          ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
          ...(opts.timeoutMs ? { stallTimeoutMs: opts.timeoutMs } : {}),
          skipGitRepoCheck: true,
          disableRetry: true,
          ephemeral: ephemeralFlag,
          env: opts.env,
        });

    if (opts.threadId && !legacy.ok) {
      legacy = await this.codex.exec({
        cwd: opts.cwd,
        sandbox: opts.sandboxMode,
        networkAccess,
        prompt: opts.fallbackFreshPrompt ?? opts.prompt,
        ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
        skipGitRepoCheck: true,
        disableRetry: true,
        ephemeral: ephemeralFlag,
        env: opts.env,
      });
    }

    return {
      ok: legacy.ok,
      rawText: legacy.rawText,
      threadId: legacy.threadId ?? opts.threadId,
      turnId,
      traceSummary: '',
      interrupted: false,
      error: legacy.error,
    };
  }

  private buildSessionPrompt(
    session: SessionSummary,
    userText: string,
    opts: {
      recentLimit?: number;
      systemPromptFile?: string;
      isContinuation?: boolean;
      sinceTs?: number;
      knowledgePromptBlock?: string;
    } = {},
  ): string {
    const messages = this.db.listSessionMessages(
      session.session_key,
      opts.isContinuation ? Math.max(8, opts.recentLimit ?? 12) : (opts.recentLimit ?? 20),
    );
    const openMatters = this.db.listMatters({
      sessionKey: session.session_key === 'chief' ? undefined : session.session_key,
      statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
      limit: opts.isContinuation ? 6 : 12,
    });
    const unpackedSnippets: string[] = [];
    for (const m of messages.slice(-6)) {
      for (const u of m.rich_meta.unpacked ?? []) {
        unpackedSnippets.push(
          `- [${u.kind}] ${u.title}: ${u.summary}${u.conflict ? ` ⚠️ ${u.conflict}` : ''}`,
        );
      }
    }
    const recentConvoForSearch = `${session.title} ${messages
      .slice(-6)
      .map((m) => m.content.slice(0, 160))
      .join(' ')} ${userText}`;
    const authorizedReposBlock = this.buildAuthorizedCodeReposBlock(recentConvoForSearch);
    const knowledgeBlock =
      opts.knowledgePromptBlock !== undefined
        ? opts.knowledgePromptBlock
        : (this.knowledge?.retrieveRelevantContext(recentConvoForSearch, {
            maxNodes: 3,
            maxChars: 1_200,
            recordCitations: false,
          }).promptBlock ?? '');

    // Continuation turns (`thread/resume`) send compact incremental delta while keeping the FULL
    // ongoing conversation history inside the SAME per-chat Codex thread!
    if (opts.isContinuation) {
      const sinceTs = opts.sinceTs ?? 0;
      const isTriageCont = opts.systemPromptFile === 'session-triage.md';
      return [
        `## 续轮增量上下文（同一会话持续线程：${session.title} | ${session.session_key} | 委托档位：${session.delegation_mode}）`,
        ...(messages.length > 0
          ? [
              '### 最近完整对话脉络（标记 [新] 为上轮之后新增消息，含用户本人 [me] 的回复）',
              ...messages.map((m) => {
                const isNew = sinceTs > 0 && m.created_at > sinceTs;
                return `${isNew ? '[新] ' : ''}[${m.role} | ${m.sender_name || m.role} | ext=${m.ext_id}] ${m.content.slice(0, 280)}`;
              }),
            ]
          : []),
        ...(unpackedSnippets.length > 0 ? ['### 新增预拆包上下文', ...unpackedSnippets] : []),
        ...(authorizedReposBlock ? ['', authorizedReposBlock] : []),
        ...(knowledgeBlock ? ['', knowledgeBlock] : []),
        ...(openMatters.length > 0
          ? [
              '### 当前待处理 Matter',
              ...openMatters.map(
                (m) => `- [${m.status}] ${m.id}: ${m.title} | 草稿=${m.draft_text.slice(0, 80)}`,
              ),
            ]
          : []),
        ...(isTriageCont
          ? [
              '',
              '### 连续会话分诊提醒',
              '- 你正在本飞书会话的同一个持续线程中：请直接承接此前已查过的本地代码/记忆结论和对话脉络，不要把这条新消息当成孤立单句重新追问。',
              '- 涉及代码/端上问题优先用 rg 查本地代码仓；需提案草稿与同意后计划时用 `<twin_action>{"kind":"propose_matter",...}</twin_action>`；无需打扰则回复 `NO_OP`。',
            ]
          : []),
        '',
        '## 本轮输入',
        userText,
      ].join('\n');
    }

    const sysPrompt = this.loadPromptFile(
      opts.systemPromptFile ?? 'twin.md',
      '你是 Ghost Lark 个人数字分身，读全自由、写过委托门禁、对外 100% 本人无痕。',
    );
    const pulseSnap = this.pulse?.getLatestSnapshot();
    const memoryCtx = this.memory.buildCompactContext(900);

    return [
      sysPrompt,
      '',
      '## 当前记忆与个人画像',
      memoryCtx,
      ...(authorizedReposBlock ? ['', authorizedReposBlock] : []),
      ...(knowledgeBlock ? ['', knowledgeBlock] : []),
      '',
      `## 当前焦点会话`,
      `- session_key: ${session.session_key}`,
      `- kind/subkind: ${session.kind}/${session.subkind}`,
      `- title: ${session.title}`,
      `- delegation_mode: ${session.delegation_mode}`,
      ...(session.metadata.cwd ? [`- cwd: ${String(session.metadata.cwd)}`] : []),
      ...(session.metadata.branch ? [`- branch: ${String(session.metadata.branch)}`] : []),
      ...(session.metadata.sandbox_mode === 'read-only'
        ? ['- ⚠️ 注意：本会话处于只读保护模式（未创建隔离 Worktree），严禁直接修改仓库文件！']
        : []),
      '',
      '## 最近会话消息',
      messages.length > 0
        ? messages
            .map(
              (m) =>
                `[${m.role} | ${m.sender_name || m.role} | ext=${m.ext_id}] ${m.content.slice(0, 260)}`,
            )
            .join('\n')
        : '(暂无历史消息)',
      ...(unpackedSnippets.length > 0
        ? ['', '## 已自动预拆包的关联上下文', ...unpackedSnippets]
        : []),
      ...(openMatters.length > 0
        ? [
            '',
            '## 活跃待处理 Matter',
            ...openMatters.map(
              (m) =>
                `- [${m.status}] ${m.id} (${m.origin_title}): ${m.title} | 草稿=${m.draft_text.slice(0, 80)}`,
            ),
          ]
        : []),
      ...(pulseSnap && pulseSnap.updated_at > 0
        ? ['', '## 今日研发脉搏摘要', pulseSnap.todayNarrative]
        : []),
      '',
      '## 本轮输入',
      userText,
    ].join('\n');
  }

  /**
   * v7.0 Q9: Extracts ONLY clean human-readable tool/judgment/steer steps for a turn,
   * strictly filtering out per-token `draft_delta` / `reasoning_delta` / raw `tool_output` noise!
   */
  private extractCleanHumanTraceSteps(
    turnId: string | null | undefined,
  ): Array<{ kind: string; title: string; command?: string; duration_ms?: number | null }> {
    if (!turnId) return [];
    const rows = this.db.listTraceEventsByTurn(turnId);
    const out: Array<{ kind: string; title: string; command?: string; duration_ms?: number | null }> = [];
    for (const ev of rows) {
      if (
        ev.kind === 'draft_delta' ||
        ev.kind === 'reasoning_delta' ||
        ev.kind === 'tool_output' ||
        ev.kind === 'turn_start'
      ) {
        continue;
      }
      if (ev.kind === 'tool_end') {
        const title = ev.title || ev.tool_name || '工具调用';
        const prev = out[out.length - 1];
        if (prev && prev.kind === 'tool_start' && prev.command && prev.command === ev.command) {
          prev.kind = 'tool_end';
          prev.duration_ms = ev.duration_ms ?? null;
          continue;
        }
        out.push({
          kind: ev.kind,
          title,
          ...(ev.command ? { command: ev.command.slice(0, 140) } : {}),
          duration_ms: ev.duration_ms ?? null,
        });
      } else if (ev.kind === 'tool_start') {
        out.push({
          kind: ev.kind,
          title: ev.title || ev.tool_name || '查证工具',
          ...(ev.command ? { command: ev.command.slice(0, 140) } : {}),
          duration_ms: null,
        });
      } else if (ev.kind === 'preliminary_judgment' && ev.content) {
        out.push({ kind: ev.kind, title: ev.content.slice(0, 140), duration_ms: null });
      } else if (ev.kind === 'steered' && ev.content) {
        out.push({ kind: ev.kind, title: `插话纠偏：${ev.content.slice(0, 120)}`, duration_ms: null });
      }
    }
    return out.slice(-15);
  }

  private inferTaskStepKind(text: string): TaskStepKind {
    const t = text.trim();
    if (/改代码|修复|修改|补齐.*代码|单测|pr\b|mr\b|worktree|分支|patch|补.*finally|兜底/i.test(t)) {
      return 'worktree_fix';
    }
    if (/查|核对|核实|定位|抓包|日志|tce|tcc|副本|泳道|路由|排查|确认.*配置|看.*源码/i.test(t)) {
      return 'investigate';
    }
    if (/回复|同步|通知|群里|找.*oncall|联系|告知|发消息|催|确认一下/i.test(t)) {
      return 'feishu_reply';
    }
    return 'manual';
  }

  private parsePartnerActionsBlock(rawText: string): {
    visibleText: string;
    steps: Array<{ kind: TaskStepKind; title: string; detail?: string; repo?: string }>;
  } {
    const steps: Array<{ kind: TaskStepKind; title: string; detail?: string; repo?: string }> = [];
    const match = rawText.match(/<partner_actions>([\s\S]*?)<\/partner_actions>/i);
    if (match?.[1]) {
      try {
        const parsed = JSON.parse(match[1].trim()) as { steps?: unknown[] };
        if (Array.isArray(parsed.steps)) {
          for (const raw of parsed.steps) {
            if (!raw || typeof raw !== 'object') continue;
            const r = raw as Record<string, unknown>;
            const title = String(r.title ?? '').trim();
            if (!title) continue;
            const kindRaw = String(r.kind ?? '').trim();
            const kind: TaskStepKind =
              kindRaw === 'investigate' ||
              kindRaw === 'worktree_fix' ||
              kindRaw === 'feishu_reply' ||
              kindRaw === 'manual'
                ? kindRaw
                : this.inferTaskStepKind(`${title} ${String(r.detail ?? '')}`);
            steps.push({
              kind,
              title: title.slice(0, 80),
              ...(typeof r.detail === 'string' && r.detail.trim() ? { detail: r.detail.trim().slice(0, 240) } : {}),
              ...(typeof r.repo === 'string' && r.repo.trim() ? { repo: r.repo.trim() } : {}),
            });
          }
        }
      } catch {
        // Ignore malformed partner_actions JSON
      }
    }
    const visibleText = rawText
      .replace(/<partner_actions>[\s\S]*?<\/partner_actions>/gi, '')
      .replace(/<twin_action>[\s\S]*?<\/twin_action>/gi, '')
      .trim();
    return { visibleText, steps: steps.slice(0, 6) };
  }

  private buildPartnerChatPrompt(opts: {
    session: SessionSummary;
    matter: Matter | null;
    userText: string;
    resolvedRepos: Array<{ name: string; path: string }>;
    knowledgePromptBlock: string;
    draftReplyOnly: boolean;
  }): string {
    const recentMsgs = this.db.listSessionMessages(opts.session.session_key, 18);
    const feishuConvo = recentMsgs
      .filter((m) => m.role === 'peer' || m.role === 'me')
      .slice(-8)
      .map((m) => `[${m.role === 'me' ? '我' : m.sender_name || '对方'}] ${m.content.slice(0, 320)}`)
      .join('\n');
    const partnerChat = recentMsgs
      .filter((m) => m.role === 'whisper_user' || m.role === 'whisper_twin' || m.role === 'topic_user' || m.role === 'topic_twin')
      .slice(-8)
      .map((m) => `[${m.role.endsWith('_user') ? '用户指令' : '搭档结论'}] ${m.content.slice(0, 360)}`)
      .join('\n');
    const repoBlock =
      opts.resolvedRepos.length > 0
        ? opts.resolvedRepos.map((r) => `- **${r.name}**: \`${r.path}\``).join('\n')
        : this.buildAuthorizedCodeReposBlock(`${opts.matter?.title ?? opts.session.title} ${opts.userText}`);
    const checklistBlock =
      opts.matter?.task_steps && opts.matter.task_steps.length > 0
        ? opts.matter.task_steps
            .map((s) => `- [${s.status === 'done' ? 'x' : ' '}] (${s.kind}) ${s.title}${s.result_summary ? ` → ${s.result_summary}` : ''}`)
            .join('\n')
        : '';
    const crossChat = opts.matter ? this.collectCrossChatClues(opts.matter) : '';

    if (opts.draftReplyOnly) {
      return [
        '# 无痕飞书回复代拟任务（严禁调用发送命令！）',
        `你正在帮用户给飞书会话「${opts.matter?.origin_title || opts.session.title}」起草一条 100% 本人口吻、简洁直接、无 AI 水印的回复草稿。`,
        '',
        '## 当前事项与已查明结论',
        `- 标题：${opts.matter?.title || opts.session.title}`,
        ...(opts.matter?.investigation_report
          ? [`- 根因报告：${opts.matter.investigation_report.summary}\n${opts.matter.investigation_report.root_cause.slice(0, 600)}`]
          : opts.matter?.judgment
            ? [`- 现有判断：${opts.matter.judgment}`]
            : []),
        ...(feishuConvo ? ['', '## 飞书原对话（最近）', feishuConvo] : []),
        ...(partnerChat ? ['', '## 你与用户的内部讨论结论（仅参考，勿暴露内部私聊细节）', partnerChat] : []),
        '',
        '## 用户要求',
        opts.userText,
        '',
        '请直接输出：`<draft_reply>这里写要发给对方的自然中文回复</draft_reply>`',
      ].join('\n');
    }

    return [
      '# 资深工程研发搭档模式（Partner Mode）',
      '你正在直接与用户本人（马俊杰）结对解决下面的真实技术/协作问题。',
      '',
      '## 铁律（必须严格遵守）',
      '1. **直接回答用户、直接推进问题解决**：优先主动调用只读工具（`rg`、`sed -n`、`git log`、只读 `bytedcli`、只读 `lark-cli`）查代码、查 TCE/TCC/泳道/配置，给出**带具体文件路径、行号、原因和可执行方案**的干货回答。',
      '2. **绝不要敷衍回复「已生成幽灵草稿」**：严禁输出 `<twin_action>`！除非用户明确点「拟回复」，否则不要擅自拟飞书草稿，更严禁发送任何外部消息或修改仓库代码。',
      '3. **给出可落地的下一步清单**：如果这个问题需要分步解决（查证 / 改代码 / 同步某人 / 线上操作），请在回复末尾附带一个 `<partner_actions>` JSON 块供用户一键采纳到解决清单。',
      '',
      '## 当前问题背景',
      `- 事项：${opts.matter?.title || opts.session.title}`,
      `- 来源会话：${opts.matter?.origin_title || opts.session.title} (${opts.session.session_key})`,
      ...(opts.matter?.is_task ? [`- 任务状态：${opts.matter.task_stage || 'working'}`] : []),
      ...(opts.matter?.investigation_report
        ? [
            `- 已有根因结论：${opts.matter.investigation_report.summary}`,
            `- 已有根因详情：${opts.matter.investigation_report.root_cause.slice(0, 700)}`,
          ]
        : opts.matter?.judgment
          ? [`- 初步判断：${opts.matter.judgment}`]
          : []),
      ...(repoBlock ? ['', '## 关联本地代码仓库（可直接 rg / sed -n 读取）', repoBlock] : []),
      ...(checklistBlock ? ['', '## 当前解决清单', checklistBlock] : []),
      ...(feishuConvo ? ['', '## 飞书群/私聊现场对话', feishuConvo] : []),
      ...(crossChat ? ['', '## 跨会话关联线索（仅内部参考）', crossChat] : []),
      ...(partnerChat ? ['', '## 此前搭档对话记录', partnerChat] : []),
      ...(opts.knowledgePromptBlock ? ['', opts.knowledgePromptBlock] : []),
      '',
      '## 用户本轮指令',
      opts.userText,
      '',
      '## 回复格式',
      '先用清晰的 Markdown 直接给出有干货的工程分析与解决步骤；如有可直接执行的下一步动作，在末尾附上：',
      '<partner_actions>{"steps":[{"kind":"investigate|worktree_fix|feishu_reply|manual","title":"简明步骤标题","detail":"具体要查/改/发什么","repo":"可选仓名"}]}</partner_actions>',
    ].join('\n');
  }

  /**
   * Unified dual-mode composer handler (`POST /api/sessions/:sessionKey/message`):
   * - `mode === 'whisper'` (default): If an active turn is running on this session, automatically
   *   injects live `turn/steer` without losing context; otherwise starts a streaming cognitive turn
   *   recording full L0/L1/L2 `TraceEvent`s and creating/updating `Matter`s through `DelegationEngine`.
   * - `mode === 'send_as_me'`: Requires explicit `confirm_direct_send === true` on `lark:*` sessions,
   *   sends directly via `lark-cli --as user` (100% watermark-free), logs `ledger`, and collapses any
   *   superseded open draft Matter in that session.
   */
  async handleSessionMessage(
    sessionKey: string,
    req: {
      mode: 'whisper' | 'send_as_me';
      text: string;
      reply_to_msg_id?: string;
      effort?: string;
      confirm_direct_send?: boolean;
      via?: 'web' | 'mac' | 'feishu';
      /** v7.0 Q2: Engineering Partner Mode — answer directly with deep analysis & action steps, NEVER hijack into ghost draft! */
      partner_mode?: boolean;
      matter_id?: string;
      draft_reply_only?: boolean;
    },
  ): Promise<{
    ok: boolean;
    session_key: string;
    steered?: boolean;
    turn_id?: string;
    user_message?: SessionMessage;
    assistant_message?: SessionMessage;
    matters?: Matter[];
    matter?: Matter | null;
    ledger_id?: string;
    error?: string;
  }> {
    const ts = this.now();
    const cleanText = req.text.trim();
    if (!cleanText) {
      return { ok: false, session_key: sessionKey, error: 'text is required' };
    }
    const via = req.via ?? 'web';

    const session =
      this.db.getSession(sessionKey) ??
      this.db.upsertSession(
        {
          session_key: sessionKey,
          title: sessionKey === 'chief' ? '🏠 Mec' : sessionKey,
        },
        ts,
      );

    // ── Mode 2: Explicit Tab `send_as_me` direct personal Feishu send ──
    if (req.mode === 'send_as_me') {
      if (!sessionKey.startsWith('lark:')) {
        return {
          ok: false,
          session_key: sessionKey,
          error: 'send_as_me is only allowed on lark:* sessions',
        };
      }
      if (req.confirm_direct_send !== true) {
        return {
          ok: false,
          session_key: sessionKey,
          error: 'confirm_direct_send_required: explicit Tab confirmation is required to send directly to Feishu',
        };
      }

      const chatId = sessionKey.slice('lark:'.length);
      const outboundText = stripOutboundWatermarks(cleanText);
      const ops: ExecutionOp[] = req.reply_to_msg_id
        ? [
            {
              op: 'feishu.reply',
              target: chatId,
              params: {
                chat_id: chatId,
                message_id: req.reply_to_msg_id,
                text: outboundText,
              },
            },
          ]
        : [
            {
              op: 'feishu.send',
              target: chatId,
              params: { chat_id: chatId, text: outboundText },
            },
          ];

      const execRes = await this.executor.executeDirectOps({
        threadKey: `direct:${sessionKey}:${ts}`,
        choice: 'send_as_me',
        ops,
        payloadSha: `direct_${ts}_${randomUUID().slice(0, 8)}`,
        via,
        chatId,
        messageId: req.reply_to_msg_id,
        ruleExplanation: 'direct_send_as_me',
      });
      if (!execRes.ok) {
        return {
          ok: false,
          session_key: sessionKey,
          ledger_id: execRes.ledger_id,
          error: execRes.error ?? 'direct_feishu_send_failed',
        };
      }

      const extId =
        typeof execRes.receipt.message_id === 'string' && execRes.receipt.message_id.trim()
          ? execRes.receipt.message_id.trim()
          : `me_${ts}_${randomUUID().slice(0, 6)}`;
      const { message } = this.db.upsertSessionMessage({
        session_key: sessionKey,
        ext_id: extId,
        role: 'me',
        sender_name: '我',
        reply_to_ext_id: req.reply_to_msg_id ?? null,
        content: outboundText,
        rich_meta: {
          ghost_sent: false,
          ledger_id: execRes.ledger_id,
          can_undo: execRes.undo.length > 0,
        },
        created_at: this.now(),
      });

      // Collapse any superseded pending draft Matters in this session
      const openDrafts = this.db.listMatters({
        sessionKey,
        statuses: ['pending_approval', 'delayed_countdown', 'intercepted'],
      });
      for (const m of openDrafts) {
        // v7.0 Q4: NEVER auto-dismiss an active persistent Task when sending a Feishu message!
        if (m.is_task && m.task_stage !== 'resolved') continue;
        const dismissed = this.db.upsertMatter({
          ...m,
          status: 'dismissed',
          countdown_ends_at: null,
          resolved_via: `${via}:send_as_me`,
          updated_at: this.now(),
        });
        this.bus.emit({ type: 'matter.updated', matter: dismissed });
      }

      const updatedSess = this.db.upsertSession(
        {
          session_key: sessionKey,
          last_message_preview: outboundText.slice(0, 120),
          last_message_sender: '我',
          last_activity_at: message.created_at,
        },
        this.now(),
      );
      this.bus.emit({ type: 'message.created', session_key: sessionKey, message });
      this.bus.emit({ type: 'session.updated', session: updatedSess });

      // SupaMec 3.0 Confirmation Point 6: Outbound follow-up sniffer on direct send_as_me
      this.autonomy?.sniffOutboundFollowup({
        chat_id: chatId,
        chat_name: session.title,
        text: outboundText,
        message_id: extId,
        created_at: message.created_at,
      });

      return {
        ok: true,
        session_key: sessionKey,
        user_message: message,
        ledger_id: execRes.ledger_id,
      };
    }

    // ── Mode 1 (DEFAULT): Whisper to Twin / Chief / Topic / Codex (with live mid-turn steer!) ──
    const userRole: SessionMessageRole =
      session.kind === 'chief'
        ? 'chief_user'
        : session.kind === 'topic'
          ? 'topic_user'
          : session.kind === 'codex'
            ? 'codex_user'
            : 'whisper_user';
    const twinRole: SessionMessageRole =
      session.kind === 'chief'
        ? 'chief_twin'
        : session.kind === 'topic'
          ? 'topic_twin'
          : session.kind === 'codex'
            ? 'codex_twin'
            : 'whisper_twin';

    const { message: userMsg } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `u_${ts}_${randomUUID().slice(0, 6)}`,
      role: userRole,
      sender_name: '我',
      content: cleanText,
      rich_meta: {},
      created_at: ts,
    });
    this.bus.emit({ type: 'message.created', session_key: sessionKey, message: userMsg });

    // If a turn is already active on this session, steer it live via `turn/steer`!
    if (this.appServer?.hasActiveTurn(sessionKey)) {
      const steerRes = await this.appServer.steerActiveTurn(sessionKey, cleanText);
      if (steerRes.steered) {
        return {
          ok: true,
          session_key: sessionKey,
          steered: true,
          turn_id: steerRes.turn_id,
          user_message: userMsg,
        };
      }
    }

    // v7.0 Q2: Engineering Partner Mode (used by Chat-First Case/Task Workbench!)
    // Directly answers as a senior engineering partner with tool investigation & actionable steps,
    // NEVER hijacking user questions like "怎么解决" into "已生成幽灵草稿待你确认"!
    if (req.partner_mode) {
      const targetMatter =
        (req.matter_id ? this.db.getMatter(req.matter_id) : null) ??
        this.db.findActiveTaskForSession(sessionKey) ??
        this.db.listMatters({ sessionKey, limit: 1 })[0] ??
        null;
      const appServerOffsetP = this.appServer?.snapshotSentinelOffset() ?? 0;
      const proposalPathP = join(
        this.stateDir,
        'ctx',
        `sentinel-partner-${ts}-${randomUUID().slice(0, 6)}.jsonl`,
      );
      const guardedEnvP = this.shim.buildGuardedEnv(proposalPathP);
      const availRepos = this.listAvailableInvestigationRepos();
      const boundRepoNames = targetMatter?.investigation_repos ?? [];
      const resolvedRepos = boundRepoNames
        .map((n) => availRepos.find((r) => r.name.toLowerCase() === n.toLowerCase()))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      const partnerCwd =
        resolvedRepos[0]?.path ||
        (typeof session.metadata?.cwd === 'string' && existsSync(session.metadata.cwd)
          ? session.metadata.cwd
          : this.getWorkspaceDir());

      const retrievedKnowledgeP = this.knowledge
        ? this.knowledge.retrieveRelevantContext(
            `${targetMatter?.title ?? session.title} ${cleanText}`,
            {
              maxNodes: 3,
              maxChars: 1_500,
              recordCitations: true,
              excludeSourceIds: targetMatter?.excluded_memory_ids ?? [],
            },
          )
        : null;

      const partnerPrompt = this.buildPartnerChatPrompt({
        session,
        matter: targetMatter,
        userText: cleanText,
        resolvedRepos,
        knowledgePromptBlock: retrievedKnowledgeP?.promptBlock ?? '',
        draftReplyOnly: Boolean(req.draft_reply_only),
      });

      const sessionImagesP = this.collectRecentSessionImages(sessionKey);
      const partnerOutcome = await this.withChatTurnLock(sessionKey, async () => {
        const threadState = this.resolveSessionThread(session);
        const runRes = await this.runSessionCodexTurn({
          sessionKey,
          sessionTitle: targetMatter?.title || session.title,
          prompt: partnerPrompt,
          fallbackFreshPrompt: partnerPrompt,
          developerInstructions: req.draft_reply_only
            ? '你是用户的无痕代拟回复助手。请仅输出 <draft_reply>...</draft_reply> 内的自然中文回复草稿，严禁调用任何发送命令。'
            : '你是用户的资深工程研发搭档。先看附带的飞书截图(localImage)提取ID/泳道/报错，再查 git log -n 20 近期提交与 bytedcli 真实日志，给出可落地的工程解决方案与可由 Agent 直接执行的步骤清单（不要给人类列手动建议待办）；严禁输出 <twin_action>，严禁擅自生成飞书草稿，严禁发送外部消息。',
          userText: cleanText,
          cwd: partnerCwd,
          imagePaths: sessionImagesP,
          sandboxMode: 'workspace-write',
          networkAccess: true,
          threadId: threadState.threadId,
          persistThread: true,
          effort: req.effort || (req.draft_reply_only ? 'medium' : 'high'),
          taskKind: req.draft_reply_only ? 'chat' : 'investigate',
          env: guardedEnvP,
        });
        if (runRes.threadId && !runRes.interrupted) {
          this.persistSessionThread(sessionKey, runRes.threadId, threadState.turns, {
            lastMessageAt: userMsg.created_at,
          });
        }
        return runRes;
      });
      // Drain sentinel proposals cleanly (partner mode never auto-executes external writes)
      this.consumeInterceptedProposals(proposalPathP);
      this.appServer?.readSentinelProposalsSince(appServerOffsetP);

      if (partnerOutcome.interrupted) {
        return {
          ok: false,
          session_key: sessionKey,
          steered: false,
          turn_id: partnerOutcome.turnId,
          user_message: userMsg,
          error: 'interrupted',
        };
      }

      const rawPartnerText = partnerOutcome.rawText || '';
      const turnIdP = partnerOutcome.turnId;
      const cleanTraceSteps = this.extractCleanHumanTraceSteps(turnIdP);
      const memoryCitations = (retrievedKnowledgeP?.matchedSources ?? []).map((s) => ({
        source_id: s.id,
        title: s.title,
      }));

      let updatedMatter: Matter | null = targetMatter;
      let suggestedReply: string | undefined;
      let suggestedSteps: Array<{ kind: TaskStepKind; title: string; detail?: string; repo?: string }> = [];
      let visibleReply = '';

      if (req.draft_reply_only) {
        const draftMatch = rawPartnerText.match(/<draft_reply>([\s\S]*?)<\/draft_reply>/i);
        const extractedDraft = stripOutboundWatermarks(
          (draftMatch?.[1] ?? rawPartnerText)
            .replace(/<twin_action>[\s\S]*?<\/twin_action>/gi, '')
            .trim(),
        );
        suggestedReply = extractedDraft;
        visibleReply = extractedDraft
          ? `已为你拟好面向「${targetMatter?.origin_title || session.title}」的飞书回复草稿（未发出，确认后再点发送）：\n\n> ${extractedDraft.replace(/\n/g, '\n> ')}`
          : '未能生成有效回复草稿，请补充你想表达的要点。';
        if (targetMatter && extractedDraft) {
          updatedMatter = this.db.upsertMatter({
            ...targetMatter,
            draft_text: extractedDraft,
            updated_at: this.now(),
          });
          this.bus.emit({ type: 'matter.updated', matter: updatedMatter });
        }
      } else {
        const parsedPartner = this.parsePartnerActionsBlock(rawPartnerText);
        suggestedSteps = parsedPartner.steps;
        visibleReply =
          parsedPartner.visibleText ||
          (partnerOutcome.ok ? '已核对当前上下文，暂未发现新的阻塞点。' : `分析失败：${partnerOutcome.error || '未知错误'}`);
      }

      const { message: partnerReplyMsg } = this.db.upsertSessionMessage({
        session_key: sessionKey,
        ext_id: `p_${turnIdP}_${randomUUID().slice(0, 5)}`,
        role: twinRole,
        sender_name: '🤖 工程搭档',
        content: visibleReply,
        rich_meta: {
          turn_id: turnIdP,
          partner_mode: true,
          ...(targetMatter ? { matter_id: targetMatter.id } : {}),
          ...(partnerOutcome.traceSummary ? { trace_summary: partnerOutcome.traceSummary } : {}),
          ...(cleanTraceSteps.length > 0 ? { trace_steps: cleanTraceSteps } : {}),
          ...(suggestedSteps.length > 0 ? { suggested_steps: suggestedSteps } : {}),
          ...(suggestedReply ? { suggested_reply: suggestedReply } : {}),
          ...(memoryCitations.length > 0 ? { memory_citations: memoryCitations } : {}),
        },
        created_at: this.now(),
      });
      this.bus.emit({ type: 'message.created', session_key: sessionKey, message: partnerReplyMsg });

      return {
        ok: partnerOutcome.ok,
        session_key: sessionKey,
        steered: false,
        turn_id: turnIdP,
        user_message: userMsg,
        assistant_message: partnerReplyMsg,
        matters: updatedMatter ? [updatedMatter] : [],
        matter: updatedMatter,
      };
    }

    // SupaMec 3.0 Conversational SuperAgent Fast Paths (Knowledge Ingest / Platform Connectors / Explicit Watchers / Natural Autonomy)
    const instant30 = await this.tryHandleSuperAgent30Intent(session, cleanText, twinRole, ts);
    if (instant30) {
      return {
        ok: true,
        session_key: sessionKey,
        steered: false,
        turn_id: instant30.turnId,
        user_message: userMsg,
        assistant_message: instant30.assistantMsg,
        matters: [],
      };
    }

    const appServerOffset = this.appServer?.snapshotSentinelOffset() ?? 0;
    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-sess-${ts}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);
    const sessionCwd =
      typeof session.metadata?.cwd === 'string' && existsSync(session.metadata.cwd)
        ? session.metadata.cwd
        : this.getWorkspaceDir();
    const sessionSandbox: 'read-only' | 'workspace-write' =
      session.metadata?.sandbox_mode === 'read-only' ? 'read-only' : 'workspace-write';

    const retrievedKnowledge = this.knowledge
      ? this.knowledge.retrieveRelevantContext(cleanText, {
          maxNodes: 3,
          maxChars: 1_500,
          recordCitations: true,
        })
      : null;

    const sessionTurnOutcome = await this.withChatTurnLock(sessionKey, async () => {
      const threadState = this.resolveSessionThread(session);
      const freshPrompt = this.buildSessionPrompt(session, cleanText, {
        isContinuation: false,
        knowledgePromptBlock: retrievedKnowledge?.promptBlock ?? '',
      });
      const promptToSend = threadState.isContinuation
        ? this.buildSessionPrompt(session, cleanText, {
            isContinuation: true,
            sinceTs: threadState.lastTurnAt,
            knowledgePromptBlock: retrievedKnowledge?.promptBlock ?? '',
          })
        : freshPrompt;
      const devInstructions = this.loadPromptFile(
        'twin.md',
        '你是 Ghost Lark 个人数字分身，读全自由、写过委托门禁、对外 100% 本人无痕。',
      );
      const runRes = await this.runSessionCodexTurn({
        sessionKey,
        sessionTitle: session.title,
        prompt: promptToSend,
        fallbackFreshPrompt: freshPrompt,
        developerInstructions: devInstructions,
        userText: cleanText,
        cwd: sessionCwd,
        sandboxMode: sessionSandbox,
        networkAccess: true,
        threadId: threadState.threadId,
        persistThread: true,
        effort: req.effort,
        taskKind:
          session.kind === 'codex'
            ? 'code'
            : session.kind === 'meeting'
              ? 'meeting'
              : 'chat',
        env: guardedEnv,
      });
      if (runRes.threadId) {
        this.persistSessionThread(sessionKey, runRes.threadId, threadState.turns, {
          lastMessageAt: userMsg.created_at,
        });
      }
      return { runRes, savedThreadId: threadState.threadId };
    });

    if (sessionTurnOutcome.runRes.interrupted) {
      return {
        ok: false,
        session_key: sessionKey,
        steered: false,
        turn_id: sessionTurnOutcome.runRes.turnId,
        user_message: userMsg,
        error: 'interrupted',
      };
    }
    const rawText = sessionTurnOutcome.runRes.rawText;
    const turnId = sessionTurnOutcome.runRes.turnId;
    const traceSummary = sessionTurnOutcome.runRes.traceSummary;
    const nextThreadId = sessionTurnOutcome.runRes.threadId ?? sessionTurnOutcome.savedThreadId;
    const turnOk = sessionTurnOutcome.runRes.ok;
    const turnErr = sessionTurnOutcome.runRes.error;

    // Collect mechanically intercepted writes from BOTH per-turn fallback file AND persistent app-server shared JSONL cursor!
    const intercepted = [
      ...this.consumeInterceptedProposals(proposalPath),
      ...(this.appServer?.readSentinelProposalsSince(appServerOffset).proposals ?? []),
    ];
    const { cleanText: parsedText, actions } = extractTwinActions(rawText || '');
    for (const rec of intercepted) {
      const conv = interceptedWriteToAction(rec);
      if (conv) actions.push(conv);
    }

    const createdMatters: Matter[] = [];
    // If model emitted propose_reply / propose_send inside a Ghost Lark / Topic session, route into DelegationEngine as unified Matter!
    const topicBoundChats = Array.isArray(session.metadata?.chat_ids)
      ? (session.metadata.chat_ids as unknown[]).filter(
          (c): c is string => typeof c === 'string' && c.trim().length > 0,
        )
      : [];
    const normalizedActions: TwinStructuredAction[] = [];
    for (const act of actions) {
      if (
        this.delegation &&
        (act.kind === 'propose_reply' || act.kind === 'propose_send')
      ) {
        const targetChatId =
          act.chat_id?.trim() ||
          (sessionKey.startsWith('lark:') ? sessionKey.slice('lark:'.length) : '') ||
          (topicBoundChats[0]?.trim() || '');
        const targetSessKey = targetChatId ? `lark:${targetChatId}` : sessionKey;
        const targetSess = this.db.getSession(targetSessKey);
        const { matter } = await this.delegation.createOrUpdateMatter({
          origin_session_key: targetSessKey,
          origin_title: act.chat_name?.trim() || targetSess?.title || session.title,
          anchor_msg_id: act.kind === 'propose_reply' ? act.message_id : null,
          kind: act.kind === 'propose_reply' ? 'reply' : 'send',
          category: 'fact',
          priority: 'briefing',
          title: act.summary?.trim() || '幽灵草稿',
          judgment: act.why?.trim() || '分身已根据当前会话上下文拟好草稿',
          confidence: 0.86,
          draft_text: act.draft,
          sender_name: act.kind === 'propose_reply' ? act.sender_name : undefined,
          turn_id: turnId,
        });
        createdMatters.push(matter);
      } else {
        normalizedActions.push(act);
      }
    }

    const beforeMatterIds = new Set(this.db.listMatters({ limit: 50 }).map((m) => m.id));
    const applied = await this.applyActions(normalizedActions, {
      via,
      codexThread: nextThreadId,
      sessionKey,
    });
    for (const m of this.db.listMatters({ limit: 20 })) {
      if (!beforeMatterIds.has(m.id)) createdMatters.push(m);
    }

    // P1-5: When user asks Twin in `topic:*` or `chief` to draft a Feishu reply, attach an interactive
    // `decision` (or `receipt`) A2UI card directly onto the assistant reply bubble so it renders inline!
    let inlineA2uiCard: A2UICardBlock | undefined = applied.a2uiCards[0];
    let inlineOriginChatId: string | undefined;
    if (!inlineA2uiCard && createdMatters[0] && (session.kind === 'topic' || session.kind === 'chief')) {
      const m0 = createdMatters[0];
      inlineOriginChatId = m0.origin_session_key.startsWith('lark:')
        ? m0.origin_session_key.slice('lark:'.length)
        : topicBoundChats[0]?.trim() || undefined;
      inlineA2uiCard =
        m0.status === 'sent'
          ? buildReceiptA2UICard(m0, { originChatId: inlineOriginChatId })
          : buildDecisionA2UICard(m0, {
              originChatId: inlineOriginChatId,
              routedSessionKey: sessionKey,
            });
    }

    const replyBody =
      [parsedText, ...applied.actionNotes].filter(Boolean).join('\n\n') ||
      (turnOk ? '已收到，已同步上下文。' : `处理失败：${turnErr || '未知错误'}`);

    // Compute optional git diff if this is a twin_worktree Codex session
    let diffStat: { files: number; insertions: number; deletions: number } | undefined;
    let diffText: string | undefined;
    if (session.kind === 'codex' && session.subkind === 'twin_worktree' && this.worktree && sessionCwd) {
      try {
        const ds = await this.worktree.diffStat(sessionCwd);
        if (ds.files > 0) {
          diffStat = { files: ds.files, insertions: ds.insertions, deletions: ds.deletions };
          diffText = ds.diff.slice(0, 12_000);
        }
      } catch {
        // ignore diff errors
      }
    }

    const { message: assistantMsg } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `a_${turnId}_${randomUUID().slice(0, 5)}`,
      role: twinRole,
      sender_name:
        session.kind === 'chief'
          ? '🏠 主分身'
          : session.kind === 'topic'
            ? '📂 事项分身'
            : session.kind === 'codex'
              ? '⌨️ Codex 分身'
              : '👻 分身',
      content: replyBody,
      rich_meta: {
        turn_id: turnId,
        ...(traceSummary ? { trace_summary: traceSummary } : {}),
        ...(createdMatters[0] ? { matter_id: createdMatters[0].id } : {}),
        ...(inlineOriginChatId ? { origin_chat_id: inlineOriginChatId } : {}),
        ...(inlineA2uiCard ? { a2ui: inlineA2uiCard } : {}),
        ...(retrievedKnowledge && retrievedKnowledge.citations.length > 0
          ? { entities: retrievedKnowledge.citations }
          : {}),
        ...(applied.memoryUndoEntries[0]
          ? {
              memory_ledger_id: applied.memoryUndoEntries[0].ledger_id,
              memory_summary: applied.memoryUndoEntries[0].summary,
            }
          : {}),
        ...(diffStat ? { diff_stat: diffStat, diff: diffText } : {}),
      },
      created_at: this.now(),
    });

    const updatedSess = this.db.upsertSession(
      {
        session_key: sessionKey,
        last_message_preview: replyBody.slice(0, 120),
        last_message_sender: assistantMsg.sender_name,
        last_activity_at: assistantMsg.created_at,
        ...(nextThreadId ? { metadata: { thread_id: nextThreadId } } : {}),
      },
      this.now(),
    );

    this.bus.emit({ type: 'message.created', session_key: sessionKey, message: assistantMsg });
    this.bus.emit({ type: 'session.updated', session: updatedSess });

    return {
      ok: turnOk,
      session_key: sessionKey,
      steered: false,
      turn_id: turnId,
      user_message: userMsg,
      assistant_message: assistantMsg,
      matters: createdMatters,
      error: turnErr,
    };
  }

  async steerSession(
    sessionKey: string,
    text: string,
    action?: 'conclude_now' | 'rethink',
  ): Promise<{ ok: boolean; steered: boolean; turn_id?: string; error?: string }> {
    if (this.appServer?.hasActiveTurn(sessionKey)) {
      const res = await this.appServer.steerActiveTurn(sessionKey, text, { action });
      if (res.steered) {
        return { ok: true, steered: true, turn_id: res.turn_id };
      }
    }
    if (!text.trim()) {
      return { ok: false, steered: false, error: 'no_active_turn_to_steer' };
    }
    const turn = await this.handleSessionMessage(sessionKey, {
      mode: 'whisper',
      text,
    });
    return {
      ok: turn.ok,
      steered: false,
      turn_id: turn.turn_id,
      error: turn.error,
    };
  }

  async interruptSession(sessionKey: string): Promise<{ ok: boolean; interrupted: boolean; turn_id?: string }> {
    if (!this.appServer) {
      return { ok: true, interrupted: false };
    }
    const res = await this.appServer.interruptActiveTurn(sessionKey);
    return { ok: true, interrupted: res.interrupted, turn_id: res.turn_id };
  }

  /**
   * Conversational SupaMec 3.0 fast-paths inside unified session chat:
   * - Dropping URL / local path / code block with remember/ingest intent -> `KnowledgeEngine.ingest()` + `knowledge_ingested` A2UI card
   * - Asking to watch Meego / Codebase / BITS / Oncall -> activates `PlatformConnector` + `connector_added` A2UI card
   * - Asking to watch a specific follow-up -> creates `LiveWatcher` + `watcher_created` A2UI card
   * - Giving a natural autonomy rule ("以后这类先问我" / "以后这类你自己定") -> updates `AUTONOMY.md` + `autonomy_rules`
   */
  private async tryHandleSuperAgent30Intent(
    session: SessionSummary,
    cleanText: string,
    twinRole: SessionMessageRole,
    ts: number,
  ): Promise<{ turnId: string; assistantMsg: SessionMessage } | null> {
    const turnId = `turn30_${ts}_${randomUUID().slice(0, 6)}`;
    const senderLabel =
      session.kind === 'chief'
        ? '🏠 主分身'
        : session.kind === 'topic'
          ? '📂 事项分身'
          : session.kind === 'codex'
            ? '⌨️ Codex 分身'
            : '👻 分身';

    const persistReply = (
      content: string,
      a2ui?: A2UICardBlock,
      extraMeta: Record<string, unknown> = {},
    ): { turnId: string; assistantMsg: SessionMessage } => {
      const { message: assistantMsg } = this.db.upsertSessionMessage({
        session_key: session.session_key,
        ext_id: `a30_${turnId}`,
        role: twinRole,
        sender_name: senderLabel,
        content,
        rich_meta: {
          turn_id: turnId,
          ...(a2ui ? { a2ui } : {}),
          ...extraMeta,
        },
        created_at: this.now(),
      });
      const updatedSess = this.db.upsertSession(
        {
          session_key: session.session_key,
          last_message_preview: content.slice(0, 120),
          last_message_sender: senderLabel,
          last_activity_at: assistantMsg.created_at,
        },
        this.now(),
      );
      this.bus.emit({ type: 'message.created', session_key: session.session_key, message: assistantMsg });
      this.bus.emit({ type: 'session.updated', session: updatedSess });
      return { turnId, assistantMsg };
    };

    // 1. Direct URL / local path / code snippet -> PageIndex × LLM Wiki ingestion
    if (this.knowledge && session.kind !== 'codex') {
      const ingestIntent = detectChatIngestIntent(cleanText);
      if (ingestIntent.shouldIngest) {
        const res = await this.knowledge.ingest({
          input: ingestIntent.input,
          note: ingestIntent.note,
          session_key: session.session_key,
          turn_id: turnId,
        });
        return persistReply(
          `🧠 已将「${res.source.title}」沉淀进 PageIndex 分层记忆树（共 ${res.source.node_count} 个推理节点）并同步更新 \`KNOWLEDGE_INDEX.md\` 与 \`wiki/${res.source.slug}.md\`。`,
          res.a2uiCard,
          { source_id: res.source.id },
        );
      }
    }

    // 2. Conversational platform connector activation ("帮我盯一下 Meego / Codebase 关于我的消息")
    if (
      this.funnel &&
      /(?:盯|观察|关注|监控|同步|开启|打开|接入)/.test(cleanText) &&
      /(?:meego|codebase|bits|oncall)/i.test(cleanText) &&
      cleanText.length <= 160
    ) {
      const targets: PlatformConnectorKind[] = [];
      if (/meego/i.test(cleanText)) targets.push('meego_mine');
      if (/codebase/i.test(cleanText)) targets.push('codebase_mrs');
      if (/\bbits\b/i.test(cleanText)) targets.push('bits_mrs');
      if (/oncall/i.test(cleanText)) targets.push('lark_oncall');
      if (targets.length > 0) {
        const activated: PlatformConnector[] = [];
        for (const kind of targets) {
          const conn = this.funnel.connectors.enableByKind(kind, {
            route_session_key: session.session_key,
          });
          activated.push(conn);
        }
        const primary = activated[0]!;
        const card = buildConnectorAddedA2UICard(primary);
        if (activated.length > 1) {
          card.headline = `📡 已同时开启 ${activated.length} 个平台观察器：${activated.map((c) => c.name).join('、')}`;
        }
        return persistReply(
          `📡 已开启增量平台观察器：${activated.map((c) => `**${c.name}**`).join('、')}（采用游标水位 + 自适应指数退避轮询，无变化零打扰，有新进展会自动归流汇报）。`,
          card,
          { connector_id: primary.id },
        );
      }
    }

    // 3. Explicit natural-language Live Watcher creation ("刚跟张三说的接口改动帮我盯着后续" / "帮我盯着李四回复压测结论")
    if (
      this.autonomy &&
      /(?:帮我|替我)?(?:盯(?:着|一下|紧)|关注一下.*(?:后续|回复|进展))/.test(cleanText) &&
      !/(?:meego|codebase|bits|oncall)/i.test(cleanText) &&
      !/\boc_[A-Za-z0-9_-]+\b/.test(cleanText) &&
      cleanText.length <= 160
    ) {
      const personMatch = cleanText.match(/(?:跟|和|盯(?:着|一下)?)\s*([\u4e00-\u9fa5A-Za-z]{2,8}?)(?:说|发|回复|提|问|的|那)/);
      const targetName = personMatch?.[1]?.trim() || null;
      let targetChatId: string | null = null;
      if (targetName) {
        const localChat = this.db
          .listSessions({ filter: 'lark', limit: 100 })
          .find((s) => s.title.toLowerCase().includes(targetName.toLowerCase()));
        if (localChat && localChat.session_key.startsWith('lark:')) {
          targetChatId = localChat.session_key.slice('lark:'.length);
        }
      }
      const kws = cleanText
        .replace(/(?:帮我|替我|刚跟|刚刚跟|盯着|盯一下|后续|回复|消息|有进展叫我|有结果通知我)/g, ' ')
        .split(/[\s,，。！？、:：]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s.length <= 16 && s !== targetName)
        .slice(0, 5);
      const title = targetName
        ? `盯「${targetName}」后续：${kws[0] || cleanText.slice(0, 18)}`
        : `盯盘：${cleanText.slice(0, 22)}`;
      const { watcher } = this.autonomy.createWatcher(
        {
          title,
          origin: 'user_explicit',
          source_kind: 'feishu',
          target_chat_id: targetChatId,
          target_sender_name: targetName,
          match_keywords: kws,
          condition_desc: cleanText,
          on_match_action: 'notify',
          route_session_key: session.session_key,
          deadline_at: ts + 6 * 3_600_000,
        },
        { postCardToSession: false },
      );
      const card = buildWatcherCreatedA2UICard(watcher);
      return persistReply(
        `🔭 已挂起白盒动态盯盘「${watcher.title}」，同步写入 \`WATCHERS.md\`，有匹配动态会第一时间在这里向你汇报。`,
        card,
        { watcher_id: watcher.id },
      );
    }

    // 4. Explicit conversational natural autonomy rule ("以后这类先问我" / "以后张三问进度你直接自己定")
    if (
      this.autonomy &&
      /^(?:以后|下次).*(?:先问我|先请示我|别自动回|不要自己回|你自己定|直接自己回|直接帮我回|直接办完)/.test(cleanText) &&
      cleanText.length <= 120
    ) {
      const direction: AutonomyDirection = /(?:先问我|先请示我|别自动回|不要自己回)/.test(cleanText)
        ? 'ask_first'
        : 'auto_handle';
      const scopeHint = cleanText
        .replace(/^(?:以后|下次)/, '')
        .replace(/(?:你)?(?:先问我|先请示我|别自动回|不要自己回|你自己定|直接自己回|直接帮我回|直接办完).*$/, '')
        .trim() || '常规对话事项';
      const { rule } = this.autonomy.tuneRule({
        direction,
        scope_hint: scopeHint,
        description: cleanText,
        source: 'chat_instruction',
      });
      return persistReply(
        `已记住并实时写入 \`AUTONOMY.md\`：**${rule.description}**（${direction === 'ask_first' ? '✋ 先问我' : '⚡ 可自主处理'}）。`,
      );
    }

    return null;
  }

  /**
   * Unified cognitive loop for incoming Feishu messages (SupaMec 3.0 SuperAgent):
   * 1. Evaluates active `LiveWatcher`s first and emits `watcher_triggered` A2UI cards on hit;
   * 2. Routes incoming insight/actions into the matched project `topic:*` / `codex:*` / `meeting:*` session
   *    (or `chief` with 1-click `[↗ 拆为独立项目 Session 深聊]`);
   * 3. Applies AB-Fused Natural Autonomy (`evaluateForMatter`): high-certainty reversible grounded facts
   *    auto-execute as user (zero watermark) and emit a green `receipt` A2UI card; uncertain or redlined
   *    items emit a `decision` A2UI card with 1-click options!
   */
  private normalizeFollowUpPlan(
    rawPlan: unknown,
    draftText: string,
    originTitle: string,
    chatId: string,
    extraActions: TwinStructuredAction[] = [],
  ): MatterPlanStep[] {
    const validKinds = new Set<MatterPlanStep['kind']>([
      'reply',
      'followup_send',
      'create_watcher',
      'investigate_worktree',
      'create_todo',
      'remember',
    ]);
    const steps: MatterPlanStep[] = [];
    const seenIds = new Set<string>();

    if (Array.isArray(rawPlan)) {
      rawPlan.forEach((raw, idx) => {
        if (!raw || typeof raw !== 'object') return;
        const obj = raw as Record<string, unknown>;
        const kind = String(obj.kind ?? '').trim() as MatterPlanStep['kind'];
        const label = String(obj.label ?? '').trim();
        if (!validKinds.has(kind) || !label) return;
        const id = String(obj.id ?? `step_${idx + 1}`).trim() || `step_${idx + 1}`;
        if (seenIds.has(id)) return;
        seenIds.add(id);
        steps.push({
          id,
          kind,
          label: label.slice(0, 120),
          detail: typeof obj.detail === 'string' && obj.detail.trim() ? obj.detail.trim().slice(0, 180) : undefined,
          default_checked: obj.default_checked !== false,
          status: 'pending',
          params:
            obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
              ? (obj.params as Record<string, unknown>)
              : {},
        });
      });
    }

    // Convert extra triage actions into opt-in post-approve steps (NEVER execute before user approves!)
    for (const act of extraActions) {
      if (act.kind === 'create_watcher') {
        const id = `watch_${steps.length + 1}`;
        if (!seenIds.has(id)) {
          seenIds.add(id);
          steps.push({
            id,
            kind: 'create_watcher',
            label: act.title?.trim() || `自动盯「${originTitle}」后续进展`,
            detail: act.condition_desc?.trim() || '命中新消息后自动查证并推进到待拍板态',
            default_checked: true,
            status: 'pending',
            params: {
              title: act.title,
              source_kind: act.source_kind ?? 'feishu',
              target_chat_id: act.target_chat_id || chatId || undefined,
              target_sender_name: act.target_sender_name || originTitle,
              match_keywords: act.match_keywords ?? [],
              condition_desc: act.condition_desc,
              on_match_action: act.on_match_action ?? 'propose_reply',
              route_session_key: act.route_session_key,
            },
          });
        }
      } else if (act.kind === 'spawn_codex_worktree') {
        const id = `code_${steps.length + 1}`;
        if (!seenIds.has(id)) {
          seenIds.add(id);
          steps.push({
            id,
            kind: 'investigate_worktree',
            label: act.title?.trim() || `在隔离工作区排查代码（${act.repo_name || '自动匹配仓库'}）`,
            detail: act.prompt.slice(0, 140),
            default_checked: true,
            status: 'pending',
            params: {
              repo_name: act.repo_name,
              repo_path: act.repo_path,
              title: act.title,
              prompt: act.prompt,
            },
          });
        }
      } else if (act.kind === 'remember') {
        const id = `mem_${steps.length + 1}`;
        if (!seenIds.has(id)) {
          seenIds.add(id);
          steps.push({
            id,
            kind: 'remember',
            label: `记入长期工作记忆：${act.bullet.slice(0, 48)}`,
            default_checked: true,
            status: 'pending',
            params: {
              file: act.file ?? 'MEMORY.md',
              bullet: act.bullet,
            },
          });
        }
      }
    }

    // If the draft promises follow-up / confirmation, always surface a concrete post-approve tracking step!
    const promisesFollowUp = /(?:确认下|核一下|核实|稍后回复|待确认|等.*回复|再.*通知|我查下|排查下|跟进下|同步你)/.test(
      draftText,
    );
    if (promisesFollowUp && !steps.some((s) => s.kind === 'create_watcher')) {
      steps.push({
        id: 'watch_followup',
        kind: 'create_watcher',
        label: `自动盯「${originTitle}」后续回复，有新进展立即提醒并拟下一步方案`,
        detail: '同意发出后自动挂起追踪线（可在「追踪中」随时暂停或闭环）',
        default_checked: true,
        status: 'pending',
        params: {
          title: `跟进「${originTitle}」后续确认`,
          source_kind: 'feishu',
          target_chat_id: chatId || undefined,
          target_sender_name: originTitle,
          condition_desc: `${originTitle} 补充回复或确认后续结果`,
          on_match_action: 'propose_reply',
        },
      });
    }

    return steps.slice(0, 5);
  }

  private isKnowledgeRelevantToText(
    sourceTitle: string,
    sourceSummary: string,
    sourceTags: string[],
    contextText: string,
  ): boolean {
    const STOP = new Set([
      '群聊', '飞书', '消息', '问题', '确认', '一下', '回复', '处理', '相关', '没有',
      '可以', '需要', '我们', '这个', '那个', '进行', '情况', '什么', '怎么', '如何',
      '记录', '内容', '信息', '使用', '支持', '当前', '系统', '说明', '要求', '方案',
    ]);
    const hay = `${sourceTitle} ${sourceSummary} ${sourceTags.join(' ')}`.toLowerCase();
    const ctxLow = contextText.toLowerCase();
    const tokens = new Set<string>();
    for (const eng of ctxLow.match(/[a-z][a-z0-9_.-]{2,28}/g) ?? []) {
      if (!STOP.has(eng)) tokens.add(eng);
    }
    for (const zh of ctxLow.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      if (zh.length <= 6 && !STOP.has(zh)) tokens.add(zh);
      for (let i = 0; i <= zh.length - 2; i++) {
        const bi = zh.slice(i, i + 2);
        if (!STOP.has(bi)) tokens.add(bi);
      }
    }
    let strongHits = 0;
    let totalHits = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        totalHits++;
        if (tok.length >= 3) strongHits++;
      }
    }
    return strongHits >= 1 || totalHits >= 2;
  }

  async processIncomingLarkMessage(
    session: SessionSummary,
    message: SessionMessage,
    ctx?: {
      tier0?: Tier0EvaluationResult;
      forceCreateMatter?: boolean;
      radarSignalId?: number;
      userInstruction?: string;
      excludeSourceIds?: string[];
      existingMatterId?: string;
    },
  ): Promise<{ annotated: boolean; matter: Matter | null; routedSessionKey?: string }> {
    if (!this.delegation) return { annotated: false, matter: null };
    if (
      !ctx?.forceCreateMatter &&
      session.attention_state === 'muted' &&
      !(ctx?.tier0?.matchedWatchers.length)
    ) {
      return { annotated: false, matter: null };
    }

    const chatId = session.session_key.startsWith('lark:')
      ? session.session_key.slice('lark:'.length)
      : '';

    const trackedSignalId =
      ctx?.radarSignalId ??
      this.db.findLatestRadarSignalByExtMsgId(session.session_key, message.ext_id)?.id ??
      null;

    const syncLiveRadarSignal = (
      decision: RadarSignalDecision,
      reasonCode: string,
      reasonHuman: string,
      opts: { matterId?: string | null; routedKey?: string | null; previewOverride?: string } = {},
    ) => {
      const tsNow = this.now();
      let saved = trackedSignalId
        ? this.db.updateRadarSignal(trackedSignalId, {
            decision,
            reason_code: reasonCode,
            reason_human: reasonHuman,
            ...(opts.routedKey !== undefined ? { related_session_key: opts.routedKey } : {}),
            ...(opts.matterId !== undefined ? { related_matter_id: opts.matterId } : {}),
          })
        : null;
      if (!saved) {
        saved = this.db.recordRadarSignal({
          source_kind: 'feishu',
          channel_key: session.session_key,
          chat_id: chatId || null,
          ext_msg_id: message.ext_id,
          channel_title: session.title || chatId || '飞书会话',
          sender_name: message.sender_name || message.sender_id || null,
          preview: (opts.previewOverride ?? message.content).slice(0, 180),
          decision,
          reason_code: reasonCode,
          reason_human: reasonHuman,
          related_session_key: opts.routedKey ?? null,
          related_matter_id: opts.matterId ?? null,
          created_at: tsNow,
        });
      }
      this.bus.emit({
        type: 'radar.signal',
        signal: saved,
        stats: this.db.getRadarStats(60, tsNow),
      });
    };

    // Never turn automated bot/system push notifications into fake human DM replies!
    const isBotPush = isAutomatedSystemNotification(
      message.content,
      message.sender_id,
      undefined,
      session.title,
    );
    if (isBotPush && !ctx?.forceCreateMatter && !(ctx?.tier0?.matchedWatchers.length)) {
      syncLiveRadarSignal(
        'filtered',
        'tier0_filtered_bot_noise',
        '系统/机器人推送通知（非同事人工对话），已静默归档',
      );
      return { annotated: false, matter: null, routedSessionKey: 'chief' };
    }

    // v7.0 Q10 + v8.0 Autopilot Relay Wakeup:
    // If this conversation ALREADY has an active persistent Problem-Solving Task (`🎯 任务中`),
    // fold the incoming Feishu message seamlessly into that active Task.
    // Even better: if the Task is waiting on an automated external relay (e.g. `ENV_NO_AUTH_ERR` permission
    // or missing screenshot/LogID) OR running in `autopilot` mode, AUTOMATICALLY wake up `runAutopilotCycle`
    // to resume code fix / PPE deploy — or auto-close the Task when peer confirms verification passed!
    const activeTask = this.db.findActiveTaskForSession(session.session_key);
    if (activeTask && !ctx?.forceCreateMatter && !ctx?.existingMatterId) {
      const hasOpenBlocker = Boolean(activeTask.autopilot_blocker);
      const isBlockerGrantReply = /(?:权限|操作员|加好了|开好了|授权|抓包|日志发|可以发)/i.test(message.content);
      const peerConfirmedResolved =
        !hasOpenBlocker &&
        !isBlockerGrantReply &&
        /(?:好了|可以了|正常了|没问题了|已解决|验证通过|恢复了|能进去了|能打开了|ok了|搞定了)/i.test(
          message.content,
        ) &&
        !/(?:还是|依然|没好|不行|转圈|报错|失败|无法)/i.test(message.content);
      const effectiveMode = this.getEffectiveAutopilotMode(activeTask);
      const shouldRelayWakeup =
        !peerConfirmedResolved &&
        (Boolean(activeTask.autopilot_blocker?.auto_requested) || effectiveMode === 'auto');
      const nowTs = this.now();
      const prevTimeline = activeTask.autopilot_timeline ?? [];

      if (peerConfirmedResolved && (activeTask.task_stage === 'waiting' || effectiveMode === 'auto')) {
        const closedTask = this.db.upsertMatter({
          ...activeTask,
          status: 'dismissed',
          task_stage: 'resolved',
          task_unread_count: 0,
          autopilot_blocker: null,
          resolved_via: 'task_resolved',
          autopilot_timeline: [
            ...prevTimeline,
            {
              at: nowTs,
              kind: 'notify' as const,
              label: `✅ ${message.sender_name || '对方'}已确认恢复，任务自动闭环`,
              detail: message.content.slice(0, 120),
            },
          ].slice(-20),
          updated_at: nowTs,
        });
        this.bus.emit({ type: 'matter.updated', matter: closedTask });
        syncLiveRadarSignal(
          'accepted',
          'autopilot_task_verified_closed',
          `对方已确认恢复，任务「${closedTask.title}」自动闭环`,
          { matterId: closedTask.id, routedKey: session.session_key },
        );
        return { annotated: false, matter: closedTask, routedSessionKey: session.session_key };
      }

      const bumpedTask = this.db.upsertMatter({
        ...activeTask,
        task_unread_count: (activeTask.task_unread_count ?? 0) + 1,
        ...(shouldRelayWakeup
          ? {
              task_stage: 'working' as const,
              autopilot_timeline: [
                ...prevTimeline,
                {
                  at: nowTs,
                  kind: 'relay_resume' as const,
                  label: `⚡ 收到 ${message.sender_name || '对方'} 回复，Autopilot 自动醒来续跑`,
                  detail: message.content.slice(0, 140),
                },
              ].slice(-20),
            }
          : {}),
        updated_at: nowTs,
      });
      this.bus.emit({ type: 'matter.updated', matter: bumpedTask });
      syncLiveRadarSignal(
        'accepted',
        shouldRelayWakeup ? 'autopilot_relay_resumed' : 'folded_into_active_task',
        shouldRelayWakeup
          ? `收到回复，已自动唤醒 Autopilot 续跑「${bumpedTask.title}」`
          : `已自动并入进行中的解决任务「${bumpedTask.title}」`,
        { matterId: bumpedTask.id, routedKey: session.session_key },
      );

      if (shouldRelayWakeup) {
        void this.runAutopilotCycle(bumpedTask.id, {
          triggerNote: `${message.sender_name || '对方'}刚在飞书回复：${message.content}`,
          resumeFromBlocker: Boolean(activeTask.autopilot_blocker),
        }).catch(() => {});
      }
      return { annotated: false, matter: bumpedTask, routedSessionKey: session.session_key };
    }

    // 1. Trigger any matching active `LiveWatcher`s immediately!
    const triggeredWatchers = this.autonomy
      ? this.autonomy.matchAndTriggerWatchers({
          source_kind: 'feishu',
          chat_id: chatId || undefined,
          channel_title: session.title,
          sender_id: message.sender_id,
          sender_name: message.sender_name,
          text: message.content,
          message_created_at: message.created_at,
        })
      : [];

    // Resolve target Agent Session for SuperAgent delivery (active watcher route -> topic/codex/meeting -> chief)
    const matchedAgentSession =
      triggeredWatchers[0]?.watcher.route_session_key &&
      triggeredWatchers[0].watcher.route_session_key !== 'chief'
        ? this.db.getSession(triggeredWatchers[0].watcher.route_session_key)
        : ctx?.tier0?.matchedSessionKey
          ? this.db.getSession(ctx.tier0.matchedSessionKey)
          : matchAgentSessionForSignal(this.db.listSessions({ agentOnly: true, limit: 100 }), {
              chat_id: chatId || undefined,
              chat_name: session.title,
              text: message.content,
            });
    const routedSessionKey = matchedAgentSession?.session_key ?? 'chief';

    // Deduplicate concurrent execution: when an active LiveWatcher matched this exact incoming
    // message AND `onWatcherTriggered` is wired (`handleWatcherTriggered`), let that single
    // investigation run on the shared `lark:<chat_id>` thread instead of spawning a second racing turn!
    if (
      !ctx?.forceCreateMatter &&
      !ctx?.userInstruction &&
      triggeredWatchers.length > 0 &&
      this.autonomy?.hasTriggeredCallback()
    ) {
      syncLiveRadarSignal(
        'accepted',
        'watcher_triggered_investigating',
        `已命中追踪线「${triggeredWatchers[0]!.watcher.title}」，分身正在同一会话上下文中查证推进`,
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }

    // Fast zero-token chatter / opaque-image / live-chat cooldown filters
    const heuristic = classifyIntentHeuristic(message.content);
    const trimmedContent = message.content.trim();
    const isPureImagePlaceholder = /^\[图片\](?:\s+imageKey=[^\n]+)?$/.test(trimmedContent);
    if (!ctx?.forceCreateMatter && isPureImagePlaceholder) {
      syncLiveRadarSignal(
        'filtered',
        'pure_image_wait_text',
        '对方仅发送了一张图片，暂不打扰，等待对方补充文字或由你点右侧指派分身',
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }
    if (!ctx?.forceCreateMatter && heuristic.intent === 'chatter' && trimmedContent.length < 24) {
      syncLiveRadarSignal(
        'filtered',
        'ai_heuristic_chatter',
        '简短寒暄/收到类消息，判断无需介入回复，已跳过',
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }

    // Active Human Live-Chat Guard: if YOU personally replied in this chat within the last 120s,
    // you are actively chatting live — NEVER spam stalling/clarifying cards on short back-and-forth lines!
    const recentSessionMsgs = this.db.listSessionMessages(session.session_key, 12);
    const latestManualHumanReply = [...recentSessionMsgs]
      .reverse()
      .find((m) => m.role === 'me' && !m.rich_meta?.ghost_sent);
    const humanActivelyChatting = Boolean(
      latestManualHumanReply &&
        this.now() - latestManualHumanReply.created_at <= 120_000,
    );
    const hasTechnicalQuestion =
      /为什么|进不去|打不开|转圈|报错|白屏|崩溃|异常|端上|安卓|android|\bios\b|\bppe\b|多机房|华北|代码|排查|根因|ugflow|息流|lynx|\btcc\b|权限|配置/i.test(
        trimmedContent,
      );
    if (
      !ctx?.forceCreateMatter &&
      humanActivelyChatting &&
      !hasTechnicalQuestion &&
      trimmedContent.length < 28 &&
      triggeredWatchers.length === 0
    ) {
      syncLiveRadarSignal(
        'filtered',
        'human_actively_chatting',
        '你正在飞书与对方实时对话中，分身静默待命不打扰',
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }

    const recentQuestionCount = recentSessionMsgs
      .filter((m) => m.role === 'me' || m.role === 'ghost_annotation')
      .slice(-3)
      .filter((m) => /[？?]/.test(m.content)).length;

    const existingMatterForSession =
      (ctx?.existingMatterId ? this.db.getMatter(ctx.existingMatterId) : null) ??
      this.db
        .listMatters({
          sessionKey: session.session_key,
          statuses: ['pending_approval', 'delayed_countdown', 'intercepted'],
          limit: 5,
        })
        .find((m) => m.kind === 'reply' || m.kind === 'send') ??
      null;
    const mergedExcludedMemoryIds = [
      ...new Set([
        ...(existingMatterForSession?.excluded_memory_ids ?? []),
        ...(ctx?.excludeSourceIds ?? []),
      ]),
    ];

    const appServerOffset = this.appServer?.snapshotSentinelOffset() ?? 0;
    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-triage-${this.now()}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);
    const recentConvoContext = recentSessionMsgs
      .slice(-6)
      .map((m) => m.content.slice(0, 140))
      .join(' ');
    const retrievedKnowledge = this.knowledge
      ? this.knowledge.retrieveRelevantContext(
          `${session.title} ${recentConvoContext} ${message.content} ${ctx?.userInstruction ?? ''}`,
          {
            maxNodes: 3,
            maxChars: 1_400,
            recordCitations: true,
            excludeSourceIds: mergedExcludedMemoryIds,
          },
        )
      : null;
    const liveChatConstraint = humanActivelyChatting
      ? '\n\n【重要提醒】用户本人刚刚（2分钟内）正在飞书里亲自与对方实时沟通。除非你能通过只读查本地代码仓（ugflow 等）或记忆查出真正有价值的源码根因/解决方案，否则直接输出 NO_OP，绝不要再向对方反问或打断本人！'
      : recentQuestionCount >= 2
        ? '\n\n【防连环追问红线】我方最近几轮已经向对方提过多次问题了。本轮严禁再生成「你是卡在哪一步」「方便发下…」式追问草稿——请优先用 rg 直接查已授权本地代码仓给出基于源码的根因/结论，若无新发现则回复 NO_OP！'
        : '';
    const userInstructionBlock = ctx?.userInstruction?.trim()
      ? `\n\n【用户最新明确指示（最高优先级，务必按此重新查证、拟稿并规划后续步骤）】\n${ctx.userInstruction.trim()}`
      : '';
    const existingMatterConsolidationBlock = existingMatterForSession
      ? `\n\n【SuperAgent 合并前审要求（本会话当前已有一张尚未拍板的旧卡片 ${existingMatterForSession.id}）】\n- 旧标题：${existingMatterForSession.title}\n- 旧判断：${existingMatterForSession.judgment.slice(0, 140)}\n- 旧草稿：${existingMatterForSession.draft_text.slice(0, 220)}\n- 处理原则：请先消化旧卡片与刚收到的新消息之间的因果变化——\n  1) 若仍需回复，请把前后上下文**合并升级为唯一一份更完整的最新草稿**（系统将就地更新原卡，绝不并存两张待确认卡片）；\n  2) 若对方新消息已说明问题解决/无需再回或旧草稿已过时，请直接输出 \`NO_OP\`，系统将自动收口旧卡。`
      : '';
    const triageInput = `收到来自 ${message.sender_name || message.sender_id || '对方'} 的新消息（message_id=${message.ext_id}）：\n${message.content}${existingMatterConsolidationBlock}${liveChatConstraint}${userInstructionBlock}\n\n请先做必要的只读查证（涉及代码/端上问题优先直接 rg 查上面列出的本地代码仓源码），再判断是否需要生成 👻 批注、回复草稿和「用户同意后执行」的多步行动计划 follow_up_plan（不需要请回复 NO_OP）。`;
    const triageDevInstructions = this.loadPromptFile(
      'session-triage.md',
      '你是 Ghost Lark 个人数字分身，请基于同一会话上下文与本地源码证据给出结论和行动建议。',
    );

    let rawText = '';
    let turnId: string | null = null;
    let wasInterrupted = false;
    try {
      const turnOutcome = await this.withChatTurnLock(session.session_key, async () => {
        const threadState = this.resolveSessionThread(session);
        const freshPrompt = this.buildSessionPrompt(session, triageInput, {
          recentLimit: 12,
          systemPromptFile: 'session-triage.md',
          isContinuation: false,
          knowledgePromptBlock: retrievedKnowledge?.promptBlock ?? '',
        });
        const promptToSend = threadState.isContinuation
          ? this.buildSessionPrompt(session, triageInput, {
              recentLimit: 12,
              systemPromptFile: 'session-triage.md',
              isContinuation: true,
              sinceTs: threadState.lastTurnAt,
              knowledgePromptBlock: retrievedKnowledge?.promptBlock ?? '',
            })
          : freshPrompt;

        const triageImages = this.collectRecentSessionImages(session.session_key);
        const res = await this.runSessionCodexTurn({
          sessionKey: session.session_key,
          sessionTitle: session.title,
          prompt:
            triageImages.length > 0
              ? `${promptToSend}\n\n[视觉附件] 本会话附带了 ${triageImages.length} 张飞书截图，请务必读取图中的剧本 ID、PPE 泳道名、URL 与具体报错！`
              : promptToSend,
          fallbackFreshPrompt: freshPrompt,
          developerInstructions: triageDevInstructions,
          userText: `${recentConvoContext.slice(-180)} ${message.content}`.trim(),
          cwd: this.getWorkspaceDir(),
          imagePaths: triageImages,
          sandboxMode: 'workspace-write',
          networkAccess: true,
          threadId: threadState.threadId,
          persistThread: true,
          taskKind: 'triage',
          env: guardedEnv,
        });
        if (res.threadId && !res.interrupted) {
          this.persistSessionThread(session.session_key, res.threadId, threadState.turns, {
            lastMessageAt: message.created_at,
          });
        }
        return res;
      });
      rawText = turnOutcome.rawText;
      turnId = turnOutcome.turnId;
      wasInterrupted = turnOutcome.interrupted;
    } catch {
      rawText = '';
    }

    // If the user manually replied while the LLM was still thinking (or interrupted the turn),
    // abort cleanly — NEVER emit a stale card or fallback "收到，我确认下"!
    const postTurnMsgs = this.db.listSessionMessages(session.session_key, 10);
    const humanRepliedDuringTurn =
      !ctx?.forceCreateMatter &&
      postTurnMsgs.some(
        (m) =>
          m.role === 'me' &&
          !m.rich_meta?.ghost_sent &&
          m.ext_id !== message.ext_id &&
          m.created_at >= message.created_at,
      );
    if (wasInterrupted || humanRepliedDuringTurn) {
      syncLiveRadarSignal(
        'filtered',
        'human_replied_during_triage',
        '你在分身查证期间已亲自回复对方，已自动取消草稿不打扰',
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }

    const intercepted = [
      ...this.consumeInterceptedProposals(proposalPath),
      ...(this.appServer?.readSentinelProposalsSince(appServerOffset).proposals ?? []),
    ];
    const { cleanText, actions } = extractTwinActions(rawText || '');
    for (const rec of intercepted) {
      const conv = interceptedWriteToAction(rec);
      if (conv) actions.push(conv);
    }

    const senderIdClean = (message.sender_id ?? '').trim();
    const isHumanSender =
      message.role === 'peer' &&
      !senderIdClean.startsWith('cli_') &&
      !senderIdClean.startsWith('app_') &&
      !isBotPush;
    // Never trigger the dumb "收到，我确认下" fallback when the user is actively live-chatting!
    const isDirectHumanReachout =
      (isHumanSender &&
        !humanActivelyChatting &&
        trimmedContent.length >= 6 &&
        heuristic.intent !== 'chatter' &&
        (session.subkind === 'p2p' ||
          Boolean(ctx?.tier0?.reasons.includes('at_me')) ||
          Boolean(ctx?.tier0?.matchedWatchers.length))) ||
      Boolean(ctx?.forceCreateMatter);

    const peerSignaledClosure =
      /(?:解决了|搞定了|好了|恢复了|可以了|没问题了|不用管了|不用查了|没事了|验证通过|已经通了)/.test(
        trimmedContent,
      );
    if (isNoOpRoutineText(cleanText) && actions.length === 0 && (!isDirectHumanReachout || peerSignaledClosure)) {
      if (existingMatterForSession && peerSignaledClosure && !ctx?.forceCreateMatter) {
        const closedOld = this.db.upsertMatter({
          ...existingMatterForSession,
          status: 'dismissed',
          countdown_ends_at: null,
          resolved_via: 'superseded_by_peer_closure',
          updated_at: this.now(),
        });
        this.bus.emit({ type: 'matter.updated', matter: closedOld });
      }
      syncLiveRadarSignal(
        'filtered',
        peerSignaledClosure ? 'peer_resolved_auto_closed' : 'ai_triage_noop',
        peerSignaledClosure
          ? '对方已确认解决，已自动收口该会话旧待拍板卡片'
          : humanActivelyChatting
            ? '你正在飞书与对方实时沟通，分身暂不打扰'
            : '分身已读过该消息，判断当前无需你介入回复',
        { routedKey: routedSessionKey },
      );
      return { annotated: false, matter: null, routedSessionKey };
    }

    let annotated = false;
    const annotationLine = cleanText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (annotationLine && !isNoOpRoutineText(annotationLine)) {
      const { message: annMsg } = this.db.upsertSessionMessage({
        session_key: session.session_key,
        ext_id: `ann:${message.ext_id}`,
        role: 'ghost_annotation',
        sender_name: '👻 预判',
        reply_to_ext_id: message.ext_id,
        content: annotationLine.slice(0, 140),
        rich_meta: { ...(turnId ? { turn_id: turnId } : {}) },
        created_at: this.now(),
      });
      this.bus.emit({
        type: 'message.created',
        session_key: session.session_key,
        message: annMsg,
      });
      annotated = true;
    }

    const postSuperAgentMatterCard = (
      finalMatter: Matter,
      card: A2UICardBlock,
      isAutoHandled: boolean,
    ) => {
      const targetKey = this.db.getSession(routedSessionKey) ? routedSessionKey : 'chief';
      const tsNow = this.now();
      const { message: cardMsg } = this.db.upsertSessionMessage({
        session_key: targetKey,
        ext_id: `a2ui_${finalMatter.id}_${isAutoHandled ? 'receipt' : 'decision'}`,
        role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
        sender_name: targetKey === 'chief' ? '🏠 主分身' : '📂 事项分身',
        content: card.headline,
        rich_meta: {
          matter_id: finalMatter.id,
          ledger_id: finalMatter.ledger_id ?? undefined,
          can_undo: finalMatter.can_undo,
          origin_chat_id: chatId || undefined,
          ...(turnId ? { turn_id: turnId } : {}),
          a2ui: card,
        },
        created_at: tsNow,
      });
      const prevSess = this.db.getSession(targetKey);
      const updatedSess = this.db.upsertSession(
        {
          session_key: targetKey,
          attention_state: isAutoHandled ? 'auto_handled' : 'needs_you',
          last_message_preview: card.headline.slice(0, 120),
          last_message_sender: targetKey === 'chief' ? '主分身' : '事项分身',
          last_activity_at: tsNow,
          unread_count: (prevSess?.unread_count ?? 0) + (isAutoHandled ? 0 : 1),
        },
        tsNow,
      );
      this.bus.emit({ type: 'message.created', session_key: targetKey, message: cardMsg });
      this.bus.emit({ type: 'session.updated', session: updatedSess });
    };

    const extraTriageActions: TwinStructuredAction[] = [];
    for (const act of actions) {
      if (
        act.kind === 'create_watcher' ||
        act.kind === 'spawn_codex_worktree' ||
        act.kind === 'remember' ||
        act.kind === 'enable_connector'
      ) {
        extraTriageActions.push(
          act.kind === 'create_watcher' && !act.target_chat_id && chatId
            ? {
                ...act,
                target_chat_id: chatId,
                target_sender_name: act.target_sender_name || message.sender_name || session.title,
                route_session_key: act.route_session_key || routedSessionKey,
              }
            : act,
        );
      }
    }

    let suppressedInterrogation = false;

    const handleMatterProposal = async (proposal: {
      origin_session_key: string;
      origin_title: string;
      anchor_msg_id: string | null;
      kind: MatterKind;
      category: MatterCategory;
      priority: Matter['priority'];
      title: string;
      judgment: string;
      confidence: number;
      draft_text: string;
      evidence: MatterEvidence[];
      follow_up_plan?: MatterPlanStep[];
      sender_id?: string;
      sender_name?: string;
    }): Promise<Matter | null> => {
      const originSess = this.db.getSession(proposal.origin_session_key);
      const unpackedEvidence: MatterEvidence[] = (message.rich_meta.unpacked ?? []).map((u) => ({
        source_type: u.kind === 'calendar' ? 'lark_calendar' : u.kind === 'codebase_mr' ? 'bytedcli' : 'lark_doc',
        title: u.title,
        snippet: u.summary,
        url: u.url,
      }));
      const excludedSet = new Set(mergedExcludedMemoryIds);
      const relevanceContext = `${session.title} ${recentConvoContext} ${message.content} ${proposal.draft_text}`;
      const knowledgeEvidence: MatterEvidence[] = (retrievedKnowledge?.matchedSources ?? [])
        .filter(
          (ks) =>
            !excludedSet.has(ks.id) &&
            this.isKnowledgeRelevantToText(ks.title, ks.summary, ks.tags ?? [], relevanceContext),
        )
        .slice(0, 2)
        .map((ks) => ({
          source_type:
            ks.source_kind === 'local_code' || ks.source_kind === 'github'
              ? 'git'
              : ks.source_kind === 'codebase_repo_or_mr'
                ? 'bytedcli'
                : 'lark_doc',
          source_id: ks.id,
          title: `记忆·${ks.title}`,
          snippet: ks.summary,
          url: ks.origin_url ?? undefined,
        }));
      const combinedEvidence = [...proposal.evidence, ...unpackedEvidence, ...knowledgeEvidence];

      // Anti-Interrogation Guard: block repetitive clarifying questions without real code/doc findings
      // when we've already asked >=2 questions recently OR the user is actively live-chatting!
      const hasGroundedTechEvidence = combinedEvidence.some(
        (e) =>
          e.source_type === 'git' ||
          e.source_type === 'codex' ||
          e.source_type === 'bytedcli' ||
          e.source_type === 'lark_doc',
      );
      const draftIsPureQuestion =
        /[？?]\s*$/.test(proposal.draft_text.trim()) &&
        proposal.draft_text.trim().length < 160 &&
        !hasGroundedTechEvidence;
      if (
        !ctx?.forceCreateMatter &&
        draftIsPureQuestion &&
        (recentQuestionCount >= 2 || humanActivelyChatting)
      ) {
        suppressedInterrogation = true;
        syncLiveRadarSignal(
          'filtered',
          'anti_interrogation_suppressed',
          '已拦截无代码依据的重复追问草稿，避免频繁打扰（需强制深查点右侧「🤖 让分身处理」）',
          { routedKey: routedSessionKey },
        );
        return null;
      }

      // Normalize post-approve follow-up plan (strictly pending until user approves!)
      const followUpPlan = this.normalizeFollowUpPlan(
        proposal.follow_up_plan,
        proposal.draft_text,
        proposal.origin_title,
        chatId,
        extraTriageActions,
      );

      const autoEval = this.autonomy
        ? this.autonomy.evaluateForMatter({
            originSession: originSess,
            originSessionKey: proposal.origin_session_key,
            chatId: chatId || undefined,
            senderId: proposal.sender_id,
            senderName: proposal.sender_name,
            category: proposal.category,
            confidence: proposal.confidence,
            reversible: proposal.kind === 'reply' || proposal.kind === 'send',
            draftText: proposal.draft_text,
            evidence: combinedEvidence,
            hasEvidence: combinedEvidence.length > 0,
          })
        : null;

      // If this Matter has multi-step follow-up work or explicit rethink/forceCreate, wait for user approval!
      const caseDefaults = this.inferCaseActionDefaults({
        contextText: `${session.title} ${recentConvoContext} ${message.content}`,
        title: proposal.title,
        judgment: proposal.judgment,
        followUpPlan,
        evidence: combinedEvidence,
      });
      const requireUserApproval =
        Boolean(ctx?.forceCreateMatter) ||
        Boolean(ctx?.userInstruction) ||
        followUpPlan.length > 0 ||
        Boolean(autoEval && autoEval.outcome === 'needs_approval');

      let { matter } = await this.delegation!.createOrUpdateMatter({
        ...proposal,
        ...(ctx?.existingMatterId ? { id: ctx.existingMatterId } : {}),
        evidence: combinedEvidence,
        follow_up_plan: followUpPlan,
        excluded_memory_ids: mergedExcludedMemoryIds,
        recommended_action: caseDefaults.recommended_action,
        investigation_repos: caseDefaults.investigation_repos,
        investigation_goal: caseDefaults.investigation_goal,
        turn_id: turnId,
        ...(requireUserApproval ? { force_approve: true } : {}),
      });

      // P1-5: AB Natural Autonomy auto-execution MUST go through `delegation.executeNaturalAutoMatter`
      if (
        !requireUserApproval &&
        autoEval?.outcome === 'auto_handled' &&
        matter.status === 'pending_approval'
      ) {
        const autoRes = await this.delegation!.executeNaturalAutoMatter(
          matter.id,
          autoEval.reason,
        );
        if (autoRes) {
          matter = autoRes;
        }
      }

      // v8.0 Global Autopilot Auto-Promotion:
      // When Global Autopilot Mode is `'autopilot'` and a non-redline technical issue arrives,
      // automatically promote it to an active Task and launch `runAutopilotCycle` with ZERO clicks!
      const globalAutopilot = this.db.getGlobalAutopilotMode(this.now());
      if (
        globalAutopilot === 'auto' &&
        caseDefaults.recommended_action === 'investigate' &&
        matter.status === 'pending_approval' &&
        (!matter.redline_reasons || matter.redline_reasons.length === 0)
      ) {
        const nowTsAuto = this.now();
        matter = this.db.upsertMatter({
          ...matter,
          is_task: true,
          task_stage: 'investigating',
          status: 'investigating',
          autopilot_mode: 'auto',
          autopilot_timeline: [
            {
              at: nowTsAuto,
              kind: 'investigate',
              label: '⚡ Auto 模式已接管，正在自动看图与深度排查',
              detail: message.content.slice(0, 120),
            },
          ],
          updated_at: nowTsAuto,
        });
        this.bus.emit({ type: 'matter.updated', matter });
        void this.runAutopilotCycle(matter.id, { triggerNote: message.content }).catch(() => {});
      }

      if (matter.status === 'sent') {
        if (this.autonomy) {
          const receiptCard = buildReceiptA2UICard(matter, {
            originChatId: chatId || undefined,
            peerSnippet: message.content,
            autonomyReason: autoEval?.reason,
          });
          if (retrievedKnowledge?.citations.length) {
            receiptCard.entities = [...(receiptCard.entities ?? []), ...retrievedKnowledge.citations.slice(0, 2)];
          }
          postSuperAgentMatterCard(matter, receiptCard, true);
        }
        syncLiveRadarSignal(
          'auto_handled',
          'natural_autonomy_auto_sent',
          autoEval?.reason || '高确定性事实问答，分身已直接替你回复并留痕可撤回',
          {
            matterId: matter.id,
            routedKey: routedSessionKey,
            previewOverride: `已替你回复：${matter.draft_text.slice(0, 120)}`,
          },
        );
      } else if (
        matter.status === 'pending_approval' ||
        matter.status === 'delayed_countdown' ||
        matter.status === 'intercepted'
      ) {
        if (this.autonomy) {
          const decisionCard = buildDecisionA2UICard(matter, {
            originChatId: chatId || undefined,
            peerSnippet: message.content,
            routedSessionKey,
          });
          if (retrievedKnowledge?.citations.length) {
            decisionCard.entities = [...(decisionCard.entities ?? []), ...retrievedKnowledge.citations.slice(0, 2)];
          }
          postSuperAgentMatterCard(matter, decisionCard, false);
        }
        syncLiveRadarSignal(
          'accepted',
          'matter_proposed',
          followUpPlan.length > 0
            ? `已生成待拍板方案（含 ${followUpPlan.length} 项同意后自动执行计划）`
            : '已查证并生成待拍板行动方案，等你确认',
          { matterId: matter.id, routedKey: routedSessionKey },
        );
      }

      return matter;
    };

    let createdMatter: Matter | null = null;
    for (const act of actions) {
      if (act.kind === 'propose_matter' && (act.draft_text?.trim() || act.matter_kind === 'investigation')) {
        createdMatter = await handleMatterProposal({
          origin_session_key: act.origin_session_key?.trim() || session.session_key,
          origin_title: act.origin_title?.trim() || session.title,
          anchor_msg_id: act.anchor_msg_id?.trim() || message.ext_id,
          kind: act.matter_kind ?? 'reply',
          category: act.category ?? 'fact',
          priority: act.priority ?? (heuristic.urgency === 2 ? 'interrupt' : 'briefing'),
          title: act.title?.trim() || `回复 ${message.sender_name || session.title}`,
          judgment: act.judgment?.trim() || annotationLine || '分身已拟好行动方案',
          confidence: typeof act.confidence === 'number' ? act.confidence : 0.85,
          draft_text: (act.draft_text ?? '').trim(),
          evidence: Array.isArray(act.evidence) ? act.evidence : [],
          follow_up_plan: Array.isArray(act.follow_up_plan) ? act.follow_up_plan : undefined,
          sender_id: act.sender_id ?? message.sender_id,
          sender_name: act.sender_name ?? message.sender_name,
        });
      } else if (act.kind === 'propose_reply' || act.kind === 'propose_send') {
        createdMatter = await handleMatterProposal({
          origin_session_key: session.session_key,
          origin_title: session.title,
          anchor_msg_id: act.kind === 'propose_reply' ? act.message_id || message.ext_id : message.ext_id,
          kind: act.kind === 'propose_reply' ? 'reply' : 'send',
          category: 'fact',
          priority: heuristic.urgency === 2 ? 'interrupt' : 'briefing',
          title: act.summary?.trim() || `回复 ${message.sender_name || session.title}`,
          judgment: act.why?.trim() || annotationLine || '分身已拟好回复草稿',
          confidence: 0.85,
          draft_text: act.draft,
          evidence: [],
          sender_id: message.sender_id,
          sender_name: message.sender_name,
        });
      }
    }

    // Never silently drop a real human colleague's substantive 1v1 DM or explicit @me when LLM returned
    // NO_OP, errored, or produced text without ANY structured `<twin_action>` — UNLESS we intentionally
    // suppressed repetitive interrogation or the user is actively live-chatting!
    if (!createdMatter && !suppressedInterrogation && isDirectHumanReachout && extraTriageActions.length === 0) {
      const senderLabel = message.sender_name || session.title || '同事';
      const reachKind = session.subkind === 'p2p' ? '私聊' : '@你';
      const snippet = message.content.replace(/\s+/g, ' ').trim().slice(0, 110);
      createdMatter = await handleMatterProposal({
        origin_session_key: session.session_key,
        origin_title: session.title,
        anchor_msg_id: message.ext_id,
        kind: 'reply',
        category: heuristic.intent === 'decision' ? 'stance' : 'fact',
        priority: heuristic.urgency === 2 ? 'interrupt' : 'briefing',
        title: `${senderLabel} 发来${reachKind}消息，待你查看`,
        judgment:
          annotationLine && !isNoOpRoutineText(annotationLine)
            ? annotationLine
            : `${senderLabel}：「${snippet}」——分身已捕获该消息，你可以直接改稿发出，或在下方指挥分身先查证再重写。`,
        confidence: 0.55,
        draft_text: '收到，我确认下这个情况，稍后回复你。',
        evidence: [
          {
            source_type: 'lark_chat',
            title: `${senderLabel} 原消息`,
            snippet,
          },
        ],
        sender_id: message.sender_id,
        sender_name: message.sender_name || session.title,
      });
    }

    // Only auto-apply non-matter extra triage actions (e.g. remember / watcher) if NO pending_approval Matter absorbed them!
    if (!createdMatter && extraTriageActions.length > 0) {
      const targetKey = this.db.getSession(routedSessionKey) ? routedSessionKey : 'chief';
      const appliedExtra = await this.applyActions(extraTriageActions, {
        via: 'routine',
        codexThread: null,
        sessionKey: targetKey,
      });
      for (const card of appliedExtra.a2uiCards) {
        const tsNow = this.now();
        const { message: cardMsg } = this.db.upsertSessionMessage({
          session_key: targetKey,
          ext_id: `triage_act_${message.ext_id}_${card.card_kind}_${tsNow}`,
          role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
          sender_name: targetKey === 'chief' ? '🏠 主分身' : '📂 事项分身',
          content: card.headline,
          rich_meta: {
            origin_chat_id: chatId || undefined,
            ...(turnId ? { turn_id: turnId } : {}),
            a2ui: card,
          },
          created_at: tsNow,
        });
        this.bus.emit({ type: 'message.created', session_key: targetKey, message: cardMsg });
      }
      if (appliedExtra.a2uiCards.length === 0 && appliedExtra.actionNotes.length > 0) {
        const tsNow = this.now();
        const noteText = appliedExtra.actionNotes.join('\n');
        const { message: noteMsg } = this.db.upsertSessionMessage({
          session_key: targetKey,
          ext_id: `triage_note_${message.ext_id}_${tsNow}`,
          role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
          sender_name: targetKey === 'chief' ? '🏠 主分身' : '📂 事项分身',
          content: noteText,
          rich_meta: {
            origin_chat_id: chatId || undefined,
            ...(turnId ? { turn_id: turnId } : {}),
          },
          created_at: tsNow,
        });
        this.bus.emit({ type: 'message.created', session_key: targetKey, message: noteMsg });
      }
      syncLiveRadarSignal(
        'accepted',
        'triage_extra_action',
        `分身已完成后台动作：${appliedExtra.actionNotes.slice(0, 2).join('；') || '已更新追踪/记忆'}`,
        { routedKey: targetKey },
      );
    }

    return { annotated, matter: createdMatter, routedSessionKey };
  }

  /**
   * Re-runs TwinAgent on an existing Matter card with user's explicit instruction and/or
   * newly excluded memory IDs — updates the SAME Matter card in place!
   */
  async rethinkMatter(
    matterId: string,
    opts: { instruction?: string; excludeSourceIds?: string[] } = {},
  ): Promise<{ ok: boolean; matter: Matter | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const mergedExcluded = [
      ...new Set([...(existing.excluded_memory_ids ?? []), ...(opts.excludeSourceIds ?? [])]),
    ];
    const filteredEvidence =
      mergedExcluded.length > 0
        ? existing.evidence.filter((ev) => !ev.source_id || !mergedExcluded.includes(ev.source_id))
        : existing.evidence;
    const updatedPre = this.db.upsertMatter({
      ...existing,
      evidence: filteredEvidence,
      excluded_memory_ids: mergedExcluded,
      updated_at: this.now(),
    });
    this.bus.emit({ type: 'matter.updated', matter: updatedPre });

    const session =
      this.db.getSession(existing.origin_session_key) ??
      this.db.upsertSession(
        {
          session_key: existing.origin_session_key,
          kind: existing.origin_session_key.startsWith('lark:') ? 'lark' : 'topic',
          subkind: 'p2p',
          title: existing.origin_title || existing.origin_session_key,
        },
        this.now(),
      );

    const anchorMsg =
      (existing.anchor_msg_id
        ? this.db.findSessionMessageByExtId(existing.origin_session_key, existing.anchor_msg_id)
        : null) ??
      [...this.db.listSessionMessages(existing.origin_session_key, 20)]
        .reverse()
        .find((m) => m.role === 'peer') ?? {
        id: `rethink_${existing.id}`,
        session_key: existing.origin_session_key,
        ext_id: existing.anchor_msg_id || `rethink_${existing.id}`,
        role: 'peer' as const,
        sender_id: existing.sender_id ?? undefined,
        sender_name: existing.sender_name || existing.origin_title,
        content: existing.judgment || existing.title,
        rich_meta: {},
        created_at: existing.created_at,
      };

    const res = await this.processIncomingLarkMessage(session, anchorMsg, {
      forceCreateMatter: true,
      userInstruction:
        opts.instruction?.trim() ||
        '已剔除错误/无关的记忆引用，请基于真实原对话与只读查证重新判断、重写草稿，并给出同意后可执行的后续步骤。',
      excludeSourceIds: mergedExcluded,
      existingMatterId: existing.id,
    });
    return {
      ok: true,
      matter: res.matter ?? this.db.getMatter(existing.id) ?? updatedPre,
    };
  }

  /**
   * Collects read-only cross-chat clues from OTHER Feishu conversations involving the SAME colleague
   * (e.g., when investigating a group chat bug like `oc_8f56ba71d1f9baa9e339b1f60381a012`, automatically
   * pulls extra repro clues the same person sent in DM!) without ever leaking DM text into outbound replies.
   */
  private collectCrossChatClues(matter: Matter): string {
    const senderId = (matter.sender_id ?? '').trim();
    const senderName = (matter.sender_name ?? '').trim();
    if (!senderId && !senderName) return '';

    const cutoff = this.now() - 48 * 3_600_000;
    const otherLarkSessions = this.db
      .listSessions({ filter: 'lark', limit: 60 })
      .filter((s) => s.session_key !== matter.origin_session_key);
    const clueLines: string[] = [];

    for (const s of otherLarkSessions) {
      const msgs = this.db.listSessionMessages(s.session_key, 12);
      const matched = msgs.filter(
        (m) =>
          m.created_at >= cutoff &&
          m.role === 'peer' &&
          ((senderId && m.sender_id === senderId) ||
            (senderName && senderName.length >= 2 && (m.sender_name === senderName || s.title === senderName))),
      );
      if (matched.length === 0) continue;
      for (const m of matched.slice(-3)) {
        clueLines.push(`- [跨会话线索 · ${s.title} (${s.subkind})] ${m.content.replace(/\s+/g, ' ').slice(0, 180)}`);
      }
      if (clueLines.length >= 6) break;
    }

    return clueLines.join('\n');
  }

  /**
   * Parses `<investigation_report>{...}</investigation_report>` JSON (or graceful Markdown fallback)
   * from an investigation Agent turn into a clean structured `MatterInvestigationReport`.
   */
  private parseInvestigationReport(
    rawText: string,
    reposChecked: string[],
    turnId: string | null,
  ): MatterInvestigationReport {
    const ts = this.now();
    const tagMatch = rawText.match(/<investigation_report>([\s\S]*?)<\/investigation_report>/i);
    const candidateJson = tagMatch?.[1]?.trim() || rawText.match(/```json\s*([\s\S]*?)```/i)?.[1]?.trim() || '';
    if (candidateJson) {
      try {
        const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
        const findings: MatterInvestigationFinding[] = Array.isArray(parsed.findings)
          ? parsed.findings
              .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
              .map((f) => ({
                title: String(f.title ?? '代码依据').trim(),
                detail: String(f.detail ?? f.snippet ?? '').trim(),
                ...(typeof f.file_path === 'string' && f.file_path.trim()
                  ? { file_path: f.file_path.trim() }
                  : {}),
                ...(typeof f.lines === 'string' && f.lines.trim() ? { lines: f.lines.trim() } : {}),
              }))
              .filter((f) => f.title || f.detail)
              .slice(0, 8)
          : [];
        const nextSteps = Array.isArray(parsed.next_steps)
          ? parsed.next_steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
          : [];
        const summary = String(parsed.summary ?? '').trim();
        const rootCause = String(parsed.root_cause ?? '').trim();
        const suggestedReply =
          typeof parsed.suggested_reply === 'string' && parsed.suggested_reply.trim()
            ? stripOutboundWatermarks(parsed.suggested_reply.trim())
            : undefined;
        if (summary || rootCause) {
          return {
            summary: summary || rootCause.slice(0, 160),
            root_cause: rootCause || summary,
            findings,
            next_steps: nextSteps,
            suggested_reply: suggestedReply,
            repos_checked: reposChecked,
            completed_at: ts,
            turn_id: turnId,
          };
        }
      } catch {
        // Fall through to clean markdown extraction
      }
    }

    const cleaned = rawText
      .replace(/<investigation_report>[\s\S]*?<\/investigation_report>/gi, '')
      .replace(/<twin_action>[\s\S]*?<\/twin_action>/gi, '')
      .trim();
    const firstNonEmpty =
      cleaned
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find((l) => l.length >= 6) || '已完成只读源码排查，请查看下方详细结论。';

    return {
      summary: firstNonEmpty.slice(0, 160),
      root_cause: cleaned.slice(0, 2400) || firstNonEmpty,
      findings: [],
      next_steps: [],
      repos_checked: reposChecked,
      completed_at: ts,
      turn_id: turnId,
    };
  }

  /**
   * Decoupled Read-Only Multi-Repo Investigation Agent (`POST /api/matters/:id/investigate`):
   * - Runs strictly read-only root-cause investigation across user-selected local repos + cross-chat clues
   *   + read-only `lark-cli` / `bytedcli` WITHOUT sending any Feishu reply or editing any repo file!
   * - Reuses the SAME `chat_id` shared Codex thread (`resolveSessionThread` / `persistSessionThread`).
   * - Streams live tool/reasoning steps (`TraceEvent` + `lane.status`) supporting live steer & interrupt.
   * - Writes a structured `MatterInvestigationReport` back onto the SAME Matter (`recommended_action: 'investigated'`).
   */
  async investigateMatter(
    matterId: string,
    opts: { repos?: string[]; goal?: string; extraClue?: string } = {},
  ): Promise<{ ok: boolean; matter: Matter | null; report?: MatterInvestigationReport | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }

    const tsStart = this.now();
    const availRepos = this.listAvailableInvestigationRepos();
    const requestedRepos = (opts.repos && opts.repos.length > 0 ? opts.repos : existing.investigation_repos ?? [])
      .map((r) => r.trim())
      .filter(Boolean);

    const resolvedRepos: Array<{ name: string; path: string }> = [];
    const seenPaths = new Set<string>();
    for (const reqRepo of requestedRepos) {
      const expanded = expandHome(reqRepo);
      if (existsSync(expanded)) {
        if (!seenPaths.has(expanded)) {
          seenPaths.add(expanded);
          resolvedRepos.push({ name: basename(expanded), path: expanded });
        }
        continue;
      }
      const match = availRepos.find(
        (r) =>
          r.name.toLowerCase() === reqRepo.toLowerCase() ||
          r.path.toLowerCase().endsWith(`/${reqRepo.toLowerCase()}`),
      );
      if (match && !seenPaths.has(match.path)) {
        seenPaths.add(match.path);
        resolvedRepos.push({ name: match.name, path: match.path });
      }
    }
    if (resolvedRepos.length === 0) {
      const defaults = this.inferCaseActionDefaults({
        contextText: `${existing.origin_title} ${existing.title} ${existing.judgment}`,
        title: existing.title,
        judgment: existing.judgment,
        followUpPlan: existing.follow_up_plan ?? [],
        evidence: existing.evidence ?? [],
      });
      for (const name of defaults.investigation_repos) {
        const match = availRepos.find((r) => r.name.toLowerCase() === name.toLowerCase());
        if (match && !seenPaths.has(match.path)) {
          seenPaths.add(match.path);
          resolvedRepos.push({ name: match.name, path: match.path });
        }
      }
    }

    const goal =
      opts.goal?.trim() ||
      existing.investigation_goal?.trim() ||
      `定位「${existing.title}」的真实代码根因、触发分支与验证方案`;
    const reposNames = resolvedRepos.map((r) => r.name);

    // 1. Immediately transition Matter -> `investigating` (zero outbound message sent!)
    const investigatingMatter = this.db.upsertMatter({
      ...existing,
      status: 'investigating',
      investigation_goal: goal,
      investigation_repos: reposNames,
      updated_at: tsStart,
    });
    this.bus.emit({ type: 'matter.updated', matter: investigatingMatter });

    const session =
      this.db.getSession(existing.origin_session_key) ??
      this.db.upsertSession(
        {
          session_key: existing.origin_session_key,
          kind: existing.origin_session_key.startsWith('lark:') ? 'lark' : 'topic',
          subkind: 'p2p',
          title: existing.origin_title || existing.title,
          last_activity_at: tsStart,
        },
        tsStart,
      );

    const recentMsgs = this.db.listSessionMessages(session.session_key, 15);
    const convoBlock = recentMsgs
      .map((m) => `[${m.role} | ${m.sender_name || m.role}] ${m.content.slice(0, 320)}`)
      .join('\n');
    const crossChatClues = this.collectCrossChatClues(existing);
    const retrievedKnowledge = this.knowledge
      ? this.knowledge.retrieveRelevantContext(
          `${existing.origin_title} ${existing.title} ${goal} ${opts.extraClue ?? ''}`,
          {
            maxNodes: 4,
            maxChars: 2_000,
            recordCitations: true,
            excludeSourceIds: existing.excluded_memory_ids ?? [],
          },
        )
      : null;

    const repoListBlock =
      resolvedRepos.length > 0
        ? resolvedRepos.map((r) => `- **${r.name}**: \`${r.path}\``).join('\n')
        : `- 默认工作区: \`${this.getWorkspaceDir()}\``;

    const investigationPrompt = [
      '# SuperAgent 只读根因深度排查任务（严禁修改代码、严禁发送任何外部消息！）',
      '',
      '你正在代表用户执行**独立只读深度排查**。你的任务不是安抚回复，而是用 `rg`、`sed -n`、`git log`、只读 `lark-cli`、只读 `bytedcli` 找到**确凿的代码根因和可验证证据**。',
      '',
      '## 排查目标',
      `- 事项：${existing.title}`,
      `- 来源会话：${existing.origin_title} (${existing.origin_session_key})`,
      `- 明确排查指令：${goal}`,
      ...(opts.extraClue?.trim() ? [`- 用户补充线索：${opts.extraClue.trim()}`] : []),
      '',
      '## 待排查的本地代码仓库（优先直接 rg / sed -n 读源码！）',
      repoListBlock,
      '',
      '## 原会话最近上下文',
      convoBlock || '(无)',
      ...(crossChatClues
        ? [
            '',
            '## 跨会话关联线索（仅作只读排障参考，严禁在群回复草稿中直接暴露私聊原话！）',
            crossChatClues,
          ]
        : []),
      ...(retrievedKnowledge?.promptBlock ? ['', retrievedKnowledge.promptBlock] : []),
      '',
      '## 严格输出格式',
      '排查完成后，请输出一个合法的 `<investigation_report>` JSON 块：',
      '```',
      '<investigation_report>{"summary":"1-2句直击根因的核心结论","root_cause":"详细解释完整调用链、触发条件、为什么复现及区分分支","findings":[{"title":"关键代码位置标题","detail":"该处逻辑说明","file_path":"相对或绝对路径","lines":"L120-L155"}],"next_steps":["建议下一步1","建议下一步2"],"suggested_reply":"供用户审阅后再决定是否发出的100%本人无痕回复草稿（若无需发消息可留空）"}</investigation_report>',
      '```',
    ].join('\n');

    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-inv-${tsStart}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);
    const primaryCwd = resolvedRepos[0]?.path || this.getWorkspaceDir();

    const invImages = await this.ensureSessionImagesDownloaded(session.session_key);
    const invPromptWithSop = [
      investigationPrompt,
      '',
      '## 资深研发排查 SOP（强制优先顺序）',
      ...(invImages.length > 0
        ? [
            `1. **先看附带的 ${invImages.length} 张飞书截图 (localImage)**：直接读取图里的剧本 ID、PPE 泳道名（如 \`ppe_...\`）、接口 URL、状态码和 LogID。`,
          ]
        : ['1. 从原消息和跨会话线索提取具体 ID、PPE 泳道名与时间窗口。']),
      '2. **查近期回归提交**：优先在相关代码仓运行 `git log -n 20 --stat`，90%「原本可用现在坏了」的问题由近期提交（如新增鉴权/RPC 校验）引起！',
      '3. **查真实日志与平台状态**：用只读 `bytedcli` 查对应服务日志 / TCE / PPE 集群状态。',
      '4. **严禁输出给人类的空泛建议当下一步**：`next_steps` 只写 Agent 可直接执行的动作（改哪个文件、查哪个日志、或发什么精准求助消息）。',
    ].join('\n');

    try {
      const outcome = await this.withChatTurnLock(session.session_key, async () => {
        const threadState = this.resolveSessionThread(session);
        const res = await this.runSessionCodexTurn({
          sessionKey: session.session_key,
          sessionTitle: `🔍 排查：${existing.title}`,
          prompt: invPromptWithSop,
          fallbackFreshPrompt: invPromptWithSop,
          developerInstructions:
            '你是资深根因排查工程师。先读截图(localImage)再查 git log 近期提交与 bytedcli 真实日志；严禁修改任何文件，严禁发送外部消息；必须输出结构化 <investigation_report> JSON。',
          userText: `${existing.title} ${goal} ${opts.extraClue ?? ''}`.trim(),
          cwd: primaryCwd,
          imagePaths: invImages,
          sandboxMode: 'workspace-write',
          networkAccess: true,
          threadId: threadState.threadId,
          persistThread: true,
          effort: 'high',
          taskKind: 'investigate',
          timeoutMs: 300_000,
          env: guardedEnv,
        });
        if (res.threadId && !res.interrupted) {
          this.persistSessionThread(session.session_key, res.threadId, threadState.turns);
        }
        return res;
      });

      if (outcome.interrupted) {
        const restored = this.db.upsertMatter({
          ...investigatingMatter,
          status: 'pending_approval',
          updated_at: this.now(),
        });
        this.bus.emit({ type: 'matter.updated', matter: restored });
        return { ok: false, matter: restored, error: 'interrupted' };
      }

      const report = this.parseInvestigationReport(outcome.rawText || '', reposNames, outcome.turnId);
      const findingEvidence: MatterEvidence[] = report.findings.slice(0, 4).map((f) => ({
        source_type: 'git',
        title: f.file_path ? `${basename(f.file_path)}${f.lines ? `:${f.lines}` : ''}` : f.title,
        snippet: `${f.title}：${f.detail}`.slice(0, 200),
      }));
      const mergedEvidence = [...findingEvidence, ...existing.evidence].slice(0, 6);
      const cleanTraceSteps = this.extractCleanHumanTraceSteps(outcome.turnId);
      const memoryCitations = (retrievedKnowledge?.matchedSources ?? []).map((s) => ({
        source_id: s.id,
        title: s.title,
      }));
      const defaultRepoName = reposNames[0] || undefined;
      // v8.0: NEVER dump passive human homework (`manual` advice paragraphs!) into task_steps!
      // Only include genuinely Agent-executable actions (`worktree_fix` / `investigate` / `feishu_reply`).
      const suggestedSteps: Array<{ kind: TaskStepKind; title: string; detail?: string; repo?: string }> =
        report.next_steps
          .slice(0, 5)
          .map((stepText) => {
            const kind = this.inferTaskStepKind(stepText);
            return {
              kind,
              title: stepText.slice(0, 72),
              detail: stepText,
              ...(kind === 'worktree_fix' || kind === 'investigate' ? { repo: defaultRepoName } : {}),
            };
          })
          .filter((s) => s.kind !== 'manual');

      // If this item is already a persistent Task (`is_task`), auto-append unique suggested steps
      // into its Action Checklist and advance `task_stage` from `investigating` -> `working`!
      const latestBeforeComplete = this.db.getMatter(existing.id) ?? investigatingMatter;
      let nextTaskSteps = latestBeforeComplete.task_steps ?? [];
      if (latestBeforeComplete.is_task && suggestedSteps.length > 0) {
        const existingTitles = new Set(nextTaskSteps.map((s) => s.title.toLowerCase()));
        const nowTs = this.now();
        const appended: TaskChecklistStep[] = suggestedSteps
          .filter((s) => !existingTitles.has(s.title.toLowerCase()))
          .map((s) => ({
            id: `step_${nowTs.toString(36)}_${randomUUID().slice(0, 5)}`,
            kind: s.kind,
            title: s.title,
            detail: s.detail,
            status: 'todo',
            ...(s.repo ? { repo: s.repo } : {}),
            updated_at: nowTs,
          }));
        nextTaskSteps = [...nextTaskSteps, ...appended].slice(0, 12);
      }

      const completed = this.db.upsertMatter({
        ...latestBeforeComplete,
        status: 'pending_approval',
        recommended_action: 'investigated',
        judgment: report.summary,
        draft_text: report.suggested_reply || existing.draft_text,
        evidence: mergedEvidence,
        investigation_report: report,
        ...(latestBeforeComplete.is_task
          ? {
              task_stage:
                latestBeforeComplete.task_stage === 'resolved' ? 'resolved' : 'working',
              task_steps: nextTaskSteps,
            }
          : {}),
        turn_id: outcome.turnId,
        updated_at: this.now(),
      });
      this.bus.emit({ type: 'matter.updated', matter: completed });

      const findingsMd =
        report.findings.length > 0
          ? `\n\n**关键代码/依据**：\n${report.findings
              .map(
                (f) =>
                  `- **${f.title}**${f.file_path ? ` (\`${f.file_path}${f.lines ? `:${f.lines}` : ''}\`)` : ''}：${f.detail}`,
              )
              .join('\n')}`
          : '';
      const { message: repMsg } = this.db.upsertSessionMessage({
        session_key: session.session_key,
        ext_id: `inv_rep_${completed.id}_${this.now()}`,
        role: 'whisper_twin',
        sender_name: '🔍 根因排查 Agent',
        content: `**📋 排查结论**：${report.summary}\n\n${report.root_cause.slice(0, 1200)}${findingsMd}`,
        rich_meta: {
          matter_id: completed.id,
          partner_mode: true,
          ...(outcome.turnId ? { turn_id: outcome.turnId } : {}),
          ...(outcome.traceSummary ? { trace_summary: outcome.traceSummary } : {}),
          ...(cleanTraceSteps.length > 0 ? { trace_steps: cleanTraceSteps } : {}),
          ...(suggestedSteps.length > 0 ? { suggested_steps: suggestedSteps } : {}),
          ...(memoryCitations.length > 0 ? { memory_citations: memoryCitations } : {}),
          ...(report.suggested_reply ? { suggested_reply: report.suggested_reply } : {}),
        },
        created_at: this.now(),
      });
      this.bus.emit({ type: 'message.created', session_key: session.session_key, message: repMsg });

      return { ok: true, matter: completed, report };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const restored = this.db.upsertMatter({
        ...investigatingMatter,
        status: 'pending_approval',
        judgment: `排查过程出现异常（${errMsg.slice(0, 80)}），可重试或调整线索。`,
        updated_at: this.now(),
      });
      this.bus.emit({ type: 'matter.updated', matter: restored });
      return { ok: false, matter: restored, error: errMsg };
    }
  }

  /**
   * Post-Investigation Next Step (`POST /api/matters/:id/spawn-fix`):
   * Spins up an isolated Git Worktree coding session seeded with the Matter's root-cause report
   * (NEVER mutates the user's main branch!) and links it back onto `matter.investigation_report`.
   */
  async spawnWorktreeFixForMatter(
    matterId: string,
    opts: { repoPath?: string; instruction?: string } = {},
  ): Promise<{ ok: boolean; session: SessionSummary | null; matter: Matter | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, session: null, matter: null, error: `Matter not found: ${matterId}` };
    }
    const avail = this.listAvailableInvestigationRepos();
    let repoPath = '';
    if (opts.repoPath?.trim()) {
      const byName = avail.find((r) => r.name.toLowerCase() === opts.repoPath!.trim().toLowerCase());
      repoPath = byName ? byName.path : expandHome(opts.repoPath.trim());
    }
    if (!repoPath || !existsSync(repoPath)) {
      const candidates = [
        ...(existing.investigation_report?.repos_checked ?? []),
        ...(existing.investigation_repos ?? []),
      ];
      for (const name of candidates) {
        const hit = avail.find((r) => r.name.toLowerCase() === name.toLowerCase());
        if (hit) {
          repoPath = hit.path;
          break;
        }
      }
    }
    if (!repoPath) {
      repoPath = avail[0]?.path || this.getWorkspaceDir();
    }

    const report = existing.investigation_report;
    const prompt = [
      `基于以下根因排查结论，在隔离 Git Worktree 分支中完成最小化修复并补充验证测试（严禁 push / 严禁直接发消息）：`,
      `- 事项：${existing.title}`,
      ...(report ? [`- 核心结论：${report.summary}`, `- 根因详情：${report.root_cause.slice(0, 1200)}`] : [`- 背景：${existing.judgment}`]),
      ...(opts.instruction?.trim() ? [`- 用户补充要求：${opts.instruction.trim()}`] : []),
    ].join('\n');

    const opened = await this.openOrCreateSession({
      kind: 'codex',
      repo_path: repoPath,
      title: `修复：${existing.title.slice(0, 28)}`,
      prompt,
      create_worktree: true,
    });
    if (!opened.ok || !opened.session) {
      return { ok: false, session: null, matter: existing, error: opened.error || 'worktree_spawn_failed' };
    }

    const nextReport: MatterInvestigationReport = report
      ? { ...report, worktree_session_key: opened.session.session_key }
      : {
          summary: existing.judgment,
          root_cause: existing.judgment,
          findings: [],
          next_steps: [],
          repos_checked: [basename(repoPath)],
          completed_at: this.now(),
          worktree_session_key: opened.session.session_key,
        };
    const updated = this.db.upsertMatter({
      ...existing,
      investigation_report: nextReport,
      ...(existing.is_task && existing.task_stage !== 'resolved' ? { task_stage: 'working' } : {}),
      updated_at: this.now(),
    });
    this.bus.emit({ type: 'matter.updated', matter: updated });

    // v7.0 Q7: Post an inline Worktree progress card right inside the Task's chat stream so the user never leaves the Task!
    const { message: wtMsg } = this.db.upsertSessionMessage({
      session_key: existing.origin_session_key,
      ext_id: `wt_spawn_${opened.session.session_key}_${this.now()}`,
      role: 'whisper_twin',
      sender_name: '⌨️ 隔离区研发分身',
      content: `已在隔离 Git Worktree 分支（仓库 \`${basename(repoPath)}\`）启动修复任务，绝不污染当前主工作区。你可以在下方直接查看代码 Diff 或准备 Draft PR。`,
      rich_meta: {
        matter_id: updated.id,
        partner_mode: true,
        worktree_session_key: opened.session.session_key,
      },
      created_at: this.now(),
    });
    this.bus.emit({ type: 'message.created', session_key: existing.origin_session_key, message: wtMsg });

    return { ok: true, session: opened.session, matter: updated };
  }

  /**
   * Unified `+ 新建任务` handler (`POST /api/tasks/create`):
   * Creates a self-initiated Agent investigation, isolated worktree coding task, or live watcher
   * directly inside the unified Case Workbench!
   */
  async createStandaloneTask(req: {
    kind: 'investigate' | 'worktree_fix' | 'watcher';
    title?: string;
    prompt: string;
    repos?: string[];
    target_name?: string;
    target_chat_id?: string;
    sync?: boolean;
  }): Promise<{
    ok: boolean;
    matter?: Matter | null;
    session?: SessionSummary | null;
    watcher?: LiveWatcher | null;
    error?: string;
  }> {
    const cleanPrompt = req.prompt.trim();
    if (!cleanPrompt) return { ok: false, error: 'prompt is required' };
    const ts = this.now();

    if (req.kind === 'watcher') {
      if (!this.autonomy) return { ok: false, error: 'autonomy_unavailable' };
      const targetName = req.target_name?.trim() || null;
      let targetChatId = req.target_chat_id?.trim() || null;
      if (!targetChatId && targetName) {
        const hit = this.db
          .listSessions({ filter: 'lark', limit: 150 })
          .find((s) => s.title.toLowerCase().includes(targetName.toLowerCase()));
        if (hit?.session_key.startsWith('lark:')) {
          targetChatId = hit.session_key.slice('lark:'.length);
        }
      }
      const { watcher } = this.autonomy.createWatcher({
        title: req.title?.trim() || cleanPrompt.slice(0, 32),
        origin: 'user_explicit',
        source_kind: 'feishu',
        target_chat_id: targetChatId,
        target_sender_name: targetName,
        condition_desc: cleanPrompt,
        on_match_action: 'propose_reply',
        route_session_key: 'chief',
        deadline_at: ts + 8 * 3_600_000,
      });
      return { ok: true, watcher };
    }

    if (req.kind === 'worktree_fix') {
      const avail = this.listAvailableInvestigationRepos();
      const firstRepo = req.repos?.[0]
        ? avail.find((r) => r.name === req.repos![0] || r.path === req.repos![0])?.path || expandHome(req.repos[0])
        : avail[0]?.path;
      const opened = await this.openOrCreateSession({
        kind: 'codex',
        repo_path: firstRepo,
        title: req.title?.trim() || cleanPrompt.slice(0, 32),
        prompt: cleanPrompt,
        create_worktree: true,
      });
      return { ok: opened.ok, session: opened.session, error: opened.error };
    }

    // kind === 'investigate': create a standalone Case Matter and immediately dispatch read-only investigation!
    const taskId = `task_${ts.toString(36)}_${randomUUID().slice(0, 5)}`;
    const sessionKey = `topic:${taskId}`;
    const title = req.title?.trim() || cleanPrompt.slice(0, 36);
    this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'topic',
        subkind: 'topic',
        title,
        subtitle: '主动发起的根因排查',
        last_message_preview: cleanPrompt.slice(0, 100),
        last_message_sender: '我',
        last_activity_at: ts,
      },
      ts,
    );
    const { message: initMsg } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `task_init_${ts}`,
      role: 'topic_user',
      sender_name: '我',
      content: cleanPrompt,
      rich_meta: {},
      created_at: ts,
    });
    this.bus.emit({ type: 'message.created', session_key: sessionKey, message: initMsg });

    const created = this.db.upsertMatter({
      id: `mtr_${taskId}`,
      origin_session_key: sessionKey,
      origin_title: '主动排查任务',
      anchor_msg_id: initMsg.ext_id,
      sender_id: null,
      sender_name: '我',
      is_vip: false,
      kind: 'investigation',
      category: 'fact',
      priority: 'briefing',
      status: 'investigating',
      delegation_tier_applied: 'approve',
      redline_reasons: [],
      countdown_ends_at: null,
      title,
      judgment: '已派只读排查 Agent 启动源码定位…',
      confidence: 0.85,
      draft_text: '',
      original_draft_text: '',
      evidence: [],
      follow_up_plan: [],
      excluded_memory_ids: [],
      recommended_action: 'investigate',
      investigation_goal: cleanPrompt,
      investigation_repos: req.repos ?? [],
      investigation_report: null,
      is_task: true,
      task_stage: 'investigating',
      task_steps: [],
      task_unread_count: 0,
      chain: [{ session_key: sessionKey, label: title, kind: 'topic' }],
      scope_Dynamic_chips: [],
      ops: [],
      ledger_id: null,
      can_undo: false,
      seen_in_origin_at: null,
      seen_in_chief_at: null,
      resolved_via: null,
      turn_id: null,
      feishu_msg_id: null,
      created_at: ts,
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: created });

    if (req.sync) {
      const invRes = await this.investigateMatter(created.id, {
        repos: req.repos,
        goal: cleanPrompt,
      });
      return { ok: invRes.ok, matter: invRes.matter, error: invRes.error };
    }
    void this.investigateMatter(created.id, { repos: req.repos, goal: cleanPrompt }).catch(() => {});
    return { ok: true, matter: created };
  }

  /**
   * v7.0 Q3 + Q7: Promotes any Matter (even a recently `human_replied_in_feishu`-dismissed one!)
   * into a persistent Problem-Solving Task (`🎯 任务中`), optionally kicking off an immediate
   * read-only root-cause investigation to auto-populate the Task's Action Checklist.
   */
  async promoteMatterToTask(
    matterId: string,
    opts: { repos?: string[]; goal?: string; autoInvestigate?: boolean; sync?: boolean } = {},
  ): Promise<{ ok: boolean; matter: Matter | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const ts = this.now();
    const shouldInvestigate = opts.autoInvestigate !== false;
    const defaults = this.inferCaseActionDefaults({
      contextText: `${existing.origin_title} ${existing.title} ${existing.judgment}`,
      title: existing.title,
      judgment: existing.judgment,
      followUpPlan: existing.follow_up_plan ?? [],
      evidence: existing.evidence ?? [],
    });
    const repos =
      opts.repos && opts.repos.length > 0
        ? opts.repos
        : existing.investigation_repos && existing.investigation_repos.length > 0
          ? existing.investigation_repos
          : defaults.investigation_repos;
    const goal =
      opts.goal?.trim() ||
      existing.investigation_goal ||
      defaults.investigation_goal ||
      `定位并解决「${existing.title}」的真实根因`;

    // Seed initial steps if a report already exists and checklist is empty
    let steps = existing.task_steps ?? [];
    if (steps.length === 0 && existing.investigation_report?.next_steps?.length) {
      const defRepo = repos[0] || undefined;
      steps = existing.investigation_report.next_steps.slice(0, 5).map((s) => {
        const kind = this.inferTaskStepKind(s);
        return {
          id: `step_${ts.toString(36)}_${randomUUID().slice(0, 5)}`,
          kind,
          title: s.slice(0, 72),
          detail: s,
          status: 'todo',
          ...(kind === 'worktree_fix' || kind === 'investigate' ? { repo: defRepo } : {}),
          updated_at: ts,
        };
      });
    }

    const promoted = this.db.upsertMatter({
      ...existing,
      status: shouldInvestigate ? 'investigating' : 'pending_approval',
      is_task: true,
      task_stage: shouldInvestigate ? 'investigating' : 'working',
      task_steps: steps,
      task_unread_count: 0,
      investigation_repos: repos,
      investigation_goal: goal,
      resolved_via: null,
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: promoted });

    if (shouldInvestigate) {
      if (opts.sync) {
        const inv = await this.investigateMatter(promoted.id, { repos, goal });
        return { ok: inv.ok, matter: inv.matter ?? this.db.getMatter(promoted.id), error: inv.error };
      }
      void this.investigateMatter(promoted.id, { repos, goal }).catch(() => {});
    }
    return { ok: true, matter: promoted };
  }

  /**
   * v7.0 Q3 + Q6: Updates Task lifecycle stage (`investigating` | `working` | `waiting` | `resolved`),
   * bound repos, title, or clears folded Feishu unread count.
   */
  updateTaskState(
    matterId: string,
    patch: {
      task_stage?: TaskStage;
      title?: string;
      investigation_repos?: string[];
      clear_unread?: boolean;
    },
  ): { ok: boolean; matter: Matter | null; error?: string } {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const ts = this.now();
    const nextStage = patch.task_stage ?? existing.task_stage ?? 'working';
    const updated = this.db.upsertMatter({
      ...existing,
      is_task: true,
      task_stage: nextStage,
      ...(patch.title?.trim() ? { title: patch.title.trim().slice(0, 80) } : {}),
      ...(Array.isArray(patch.investigation_repos)
        ? { investigation_repos: patch.investigation_repos.map((r) => r.trim()).filter(Boolean) }
        : {}),
      ...(patch.clear_unread ? { task_unread_count: 0 } : {}),
      ...(nextStage === 'resolved'
        ? { status: 'dismissed', resolved_via: 'task_resolved' }
        : existing.status === 'dismissed'
          ? { status: 'pending_approval', resolved_via: null }
          : {}),
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: updated });
    return { ok: true, matter: updated };
  }

  /**
   * v7.0 Q3 + Q7: Manages Action Checklist steps (`add` | `toggle` | `delete` | `run`) directly inside a Task!
   */
  async manageTaskStep(
    matterId: string,
    op: {
      action: 'add' | 'toggle' | 'delete' | 'run';
      step_id?: string;
      steps?: Array<{ kind?: TaskStepKind; title: string; detail?: string; repo?: string }>;
      title?: string;
      detail?: string;
      kind?: TaskStepKind;
      repo?: string;
      sync?: boolean;
    },
  ): Promise<{
    ok: boolean;
    matter: Matter | null;
    session?: SessionSummary | null;
    error?: string;
  }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const ts = this.now();
    const currentSteps: TaskChecklistStep[] = [...(existing.task_steps ?? [])];

    if (op.action === 'add') {
      const toAdd =
        Array.isArray(op.steps) && op.steps.length > 0
          ? op.steps
          : op.title?.trim()
            ? [{ kind: op.kind, title: op.title.trim(), detail: op.detail, repo: op.repo }]
            : [];
      if (toAdd.length === 0) {
        return { ok: false, matter: existing, error: 'step title is required' };
      }
      const existingTitles = new Set(currentSteps.map((s) => s.title.toLowerCase()));
      for (const item of toAdd) {
        const cleanTitle = String(item.title ?? '').trim().slice(0, 80);
        if (!cleanTitle || existingTitles.has(cleanTitle.toLowerCase())) continue;
        existingTitles.add(cleanTitle.toLowerCase());
        const kind: TaskStepKind =
          item.kind === 'investigate' ||
          item.kind === 'worktree_fix' ||
          item.kind === 'feishu_reply' ||
          item.kind === 'manual'
            ? item.kind
            : this.inferTaskStepKind(`${cleanTitle} ${item.detail ?? ''}`);
        currentSteps.push({
          id: `step_${ts.toString(36)}_${randomUUID().slice(0, 5)}`,
          kind,
          title: cleanTitle,
          ...(item.detail?.trim() ? { detail: item.detail.trim().slice(0, 260) } : {}),
          status: 'todo',
          ...(item.repo?.trim() ? { repo: item.repo.trim() } : {}),
          updated_at: ts,
        });
      }
      const updated = this.db.upsertMatter({
        ...existing,
        is_task: true,
        task_stage: existing.task_stage ?? 'working',
        task_steps: currentSteps.slice(0, 16),
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      return { ok: true, matter: updated };
    }

    if (op.action === 'delete') {
      const next = currentSteps.filter((s) => s.id !== op.step_id);
      const updated = this.db.upsertMatter({
        ...existing,
        task_steps: next,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      return { ok: true, matter: updated };
    }

    const idx = currentSteps.findIndex((s) => s.id === op.step_id);
    if (idx < 0) {
      return { ok: false, matter: existing, error: `Task step not found: ${op.step_id ?? ''}` };
    }
    const target = currentSteps[idx]!;

    if (op.action === 'toggle') {
      currentSteps[idx] = {
        ...target,
        status: target.status === 'done' ? 'todo' : 'done',
        updated_at: ts,
      };
      const updated = this.db.upsertMatter({
        ...existing,
        task_steps: currentSteps,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      return { ok: true, matter: updated };
    }

    // action === 'run': execute step inline inside the same Task stream!
    if (target.kind === 'manual') {
      currentSteps[idx] = { ...target, status: 'done', result_summary: '已手动勾选完成', updated_at: ts };
      const updated = this.db.upsertMatter({ ...existing, task_steps: currentSteps, updated_at: ts });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      return { ok: true, matter: updated };
    }

    if (target.kind === 'feishu_reply') {
      currentSteps[idx] = { ...target, status: 'running', updated_at: ts };
      const runningM = this.db.upsertMatter({ ...existing, is_task: true, task_steps: currentSteps, updated_at: ts });
      this.bus.emit({ type: 'matter.updated', matter: runningM });
      const drafted = await this.draftReplyForMatter(matterId, target.detail || target.title);
      const latest = this.db.getMatter(matterId) ?? runningM;
      const doneSteps = (latest.task_steps ?? currentSteps).map((s) =>
        s.id === target.id
          ? {
              ...s,
              status: (drafted.ok ? 'done' : 'failed') as TaskChecklistStep['status'],
              result_summary: drafted.ok ? '已生成回复草稿，待你确认后发出' : drafted.error || '草稿生成失败',
              updated_at: this.now(),
            }
          : s,
      );
      const saved = this.db.upsertMatter({ ...latest, task_steps: doneSteps, updated_at: this.now() });
      this.bus.emit({ type: 'matter.updated', matter: saved });
      return { ok: drafted.ok, matter: saved, error: drafted.error };
    }

    if (target.kind === 'worktree_fix') {
      currentSteps[idx] = { ...target, status: 'running', updated_at: ts };
      const runningM = this.db.upsertMatter({
        ...existing,
        is_task: true,
        task_stage: 'working',
        task_steps: currentSteps,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: runningM });
      const spawned = await this.spawnWorktreeFixForMatter(matterId, {
        repoPath: target.repo || existing.investigation_repos?.[0],
        instruction: target.detail || target.title,
      });
      const latest = this.db.getMatter(matterId) ?? runningM;
      const doneSteps = (latest.task_steps ?? currentSteps).map((s) =>
        s.id === target.id
          ? {
              ...s,
              status: (spawned.ok ? 'done' : 'failed') as TaskChecklistStep['status'],
              ...(spawned.session?.session_key ? { worktree_session_key: spawned.session.session_key } : {}),
              result_summary: spawned.ok
                ? `已在隔离 Worktree 启动修复 (${spawned.session?.subtitle || '独立分支'})`
                : spawned.error || '启动失败',
              updated_at: this.now(),
            }
          : s,
      );
      const saved = this.db.upsertMatter({ ...latest, task_steps: doneSteps, updated_at: this.now() });
      this.bus.emit({ type: 'matter.updated', matter: saved });
      return { ok: spawned.ok, matter: saved, session: spawned.session, error: spawned.error };
    }

    // kind === 'investigate': run read-only investigation focused on this step!
    currentSteps[idx] = { ...target, status: 'running', updated_at: ts };
    const runningM = this.db.upsertMatter({
      ...existing,
      is_task: true,
      task_stage: 'investigating',
      task_steps: currentSteps,
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: runningM });
    const runInv = async () => {
      const inv = await this.investigateMatter(matterId, {
        repos: target.repo ? [target.repo] : existing.investigation_repos,
        goal: target.detail || target.title,
      });
      const latest = this.db.getMatter(matterId) ?? runningM;
      const doneSteps = (latest.task_steps ?? currentSteps).map((s) =>
        s.id === target.id
          ? {
              ...s,
              status: (inv.ok ? 'done' : 'failed') as TaskChecklistStep['status'],
              result_summary: inv.ok
                ? (inv.report?.summary || '只读排查完成').slice(0, 120)
                : inv.error || '排查中断',
              updated_at: this.now(),
            }
          : s,
      );
      const saved = this.db.upsertMatter({ ...latest, task_steps: doneSteps, updated_at: this.now() });
      this.bus.emit({ type: 'matter.updated', matter: saved });
      return { ok: inv.ok, matter: saved, error: inv.error };
    };
    if (op.sync) {
      return runInv();
    }
    void runInv().catch(() => {});
    return { ok: true, matter: runningM };
  }

  /**
   * v7.0 Q2: Explicit on-demand Feishu reply drafter (NEVER called automatically during Partner chat!).
   */
  async draftReplyForMatter(
    matterId: string,
    instruction?: string,
  ): Promise<{ ok: boolean; matter: Matter | null; draft?: string; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const res = await this.handleSessionMessage(existing.origin_session_key, {
      mode: 'whisper',
      text: instruction?.trim() || '请结合刚才排查出的结论，帮我起草一条简洁、直接、100% 本人口吻的飞书回复。',
      partner_mode: true,
      matter_id: existing.id,
      draft_reply_only: true,
      via: 'web',
    });
    const updated = this.db.getMatter(matterId) ?? existing;
    return {
      ok: res.ok,
      matter: updated,
      draft: updated.draft_text,
      error: res.error,
    };
  }

  /**
   * v7.0 Q8: Manual on-demand export of a local Task to external Feishu Task (`lark-cli task +create`).
   * NEVER runs automatically — only when the user explicitly clicks `↗ 同步到飞书任务`.
   */
  async exportTaskToFeishu(
    matterId: string,
  ): Promise<{ ok: boolean; matter: Matter | null; external_task_id?: string; external_task_url?: string; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const summary = existing.title.slice(0, 120);
    const descLines = [
      `来源会话：${existing.origin_title}`,
      ...(existing.investigation_report?.summary ? [`根因结论：${existing.investigation_report.summary}`] : [existing.judgment]),
      ...(existing.task_steps?.length
        ? ['解决清单：', ...existing.task_steps.map((s) => `- [${s.status === 'done' ? 'x' : ' '}] ${s.title}`)]
        : []),
    ];
    const desc = descLines.filter(Boolean).join('\n').slice(0, 1200);
    const args = ['task', '+create', '--summary', summary, '--description', desc, '--as', 'user', '--json'];
    if (!this.cmd) {
      return { ok: false, matter: existing, error: 'command_runner_unavailable' };
    }
    try {
      const r = await this.cmd.run('lark-cli', args, { timeoutMs: 20_000 });
      if (r.code !== 0) {
        return { ok: false, matter: existing, error: (r.stderr || r.stdout || 'lark-cli task +create failed').slice(0, 200) };
      }
      let taskId: string | null = null;
      let taskUrl: string | null = null;
      try {
        const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
        const data = (parsed.data ?? parsed) as Record<string, unknown>;
        const taskObj = (data.task ?? data) as Record<string, unknown>;
        taskId = String(taskObj.guid ?? taskObj.task_id ?? taskObj.id ?? '').trim() || null;
        taskUrl = String(taskObj.url ?? '').trim() || null;
      } catch {
        // Fallback id if stdout wasn't JSON
      }
      const updated = this.db.upsertMatter({
        ...existing,
        is_task: true,
        external_task_id: taskId ?? `feishu_task_${this.now()}`,
        external_task_url: taskUrl,
        updated_at: this.now(),
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      return {
        ok: true,
        matter: updated,
        external_task_id: updated.external_task_id ?? undefined,
        external_task_url: updated.external_task_url ?? undefined,
      };
    } catch (err) {
      return { ok: false, matter: existing, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ============================================================================
  // v8.0 · AUTONOMOUS ENGINEERING AUTOPILOT ENGINE (VISION + WORKTREE + PPE + RELAY)
  // ============================================================================

  getEffectiveAutopilotMode(matter: Matter | null): AutopilotMode {
    if (matter?.autopilot_mode === 'default' || matter?.autopilot_mode === 'auto') {
      return matter.autopilot_mode;
    }
    return this.db.getGlobalAutopilotMode(this.now());
  }

  setMatterAutopilotMode(
    matterId: string,
    mode: AutopilotMode | null,
  ): { ok: boolean; matter: Matter | null; error?: string } {
    const existing = this.db.getMatter(matterId);
    if (!existing) return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    const ts = this.now();
    const shouldPromote = mode === 'auto' && !existing.is_task;
    const timeline = [...(existing.autopilot_timeline ?? [])];
    if (mode === 'auto') {
      timeline.push({
        at: ts,
        kind: 'investigate',
        label: '⚡ 已切换为「Auto（自动推进，敏感问我）」',
        detail: 'AI 将自动看图、查代码、隔离区修复测试、构包发 PPE 并在遇权限阻塞时自动找人接力，涉及敏感/线上红线停下问你',
      });
    }
    const updated = this.db.upsertMatter({
      ...existing,
      autopilot_mode: mode,
      ...(shouldPromote
        ? { is_task: true, task_stage: existing.task_stage ?? 'working', status: 'pending_approval', resolved_via: null }
        : {}),
      autopilot_timeline: timeline.slice(-20),
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: updated });
    return { ok: true, matter: updated };
  }

  private parseAutopilotResult(rawText: string): {
    outcome:
      | 'resolved_and_deployed_ppe'
      | 'code_ready_awaiting_deploy'
      | 'blocked_external'
      | 'needs_human_approval'
      | 'investigated';
    summary: string;
    detail: string;
    ppe_env?: string;
    files_changed?: number;
    tests_passed?: string;
    blocker?: AutopilotBlocker & { request_message?: string };
    notify_message?: string;
  } {
    const tagMatch = rawText.match(/<autopilot_result>([\s\S]*?)<\/autopilot_result>/i);
    const jsonCandidate =
      tagMatch?.[1]?.trim() || rawText.match(/```json\s*([\s\S]*?)```/i)?.[1]?.trim() || '';
    if (jsonCandidate) {
      try {
        const p = JSON.parse(jsonCandidate) as Record<string, unknown>;
        const outcomeRaw = String(p.outcome ?? 'investigated').trim();
        const validOutcomes = new Set([
          'resolved_and_deployed_ppe',
          'code_ready_awaiting_deploy',
          'blocked_external',
          'needs_human_approval',
          'investigated',
        ]);
        const outcome = (validOutcomes.has(outcomeRaw) ? outcomeRaw : 'investigated') as
          | 'resolved_and_deployed_ppe'
          | 'code_ready_awaiting_deploy'
          | 'blocked_external'
          | 'needs_human_approval'
          | 'investigated';
        const rawBlocker = p.blocker && typeof p.blocker === 'object' ? (p.blocker as Record<string, unknown>) : null;
        let blocker: (AutopilotBlocker & { request_message?: string }) | undefined;
        if (rawBlocker && String(rawBlocker.summary ?? '').trim()) {
          const bkRaw = String(rawBlocker.kind ?? 'manual_decision').trim();
          const kind: AutopilotBlocker['kind'] =
            bkRaw === 'missing_permission' ||
            bkRaw === 'missing_info' ||
            bkRaw === 'prod_approval' ||
            bkRaw === 'manual_decision'
              ? bkRaw
              : 'manual_decision';
          blocker = {
            kind,
            summary: String(rawBlocker.summary).trim().slice(0, 240),
            target_person: typeof rawBlocker.target_person === 'string' ? rawBlocker.target_person.trim() : null,
            target_chat_id: typeof rawBlocker.target_chat_id === 'string' ? rawBlocker.target_chat_id.trim() : null,
            resume_instruction:
              typeof rawBlocker.resume_instruction === 'string' ? rawBlocker.resume_instruction.trim() : null,
            request_message:
              typeof rawBlocker.request_message === 'string'
                ? stripOutboundWatermarks(rawBlocker.request_message.trim())
                : undefined,
            auto_requested: false,
          };
        }
        return {
          outcome,
          summary: String(p.summary ?? '').trim() || '已完成本轮自主工程推进',
          detail: String(p.detail ?? p.summary ?? '').trim(),
          ppe_env: typeof p.ppe_env === 'string' && p.ppe_env.trim() ? p.ppe_env.trim() : undefined,
          files_changed: typeof p.files_changed === 'number' ? p.files_changed : undefined,
          tests_passed: typeof p.tests_passed === 'string' ? p.tests_passed.trim() : undefined,
          blocker,
          notify_message:
            typeof p.notify_message === 'string' && p.notify_message.trim()
              ? stripOutboundWatermarks(p.notify_message.trim())
              : undefined,
        };
      } catch {
        // Fall through
      }
    }
    const clean = rawText.replace(/<autopilot_result>[\s\S]*?<\/autopilot_result>/gi, '').trim();
    return {
      outcome: 'investigated',
      summary: clean.split(/\r?\n/).find((l) => l.trim().length >= 6)?.slice(0, 140) || '已完成自主排查',
      detail: clean.slice(0, 1600),
    };
  }

  /**
   * End-to-End Autonomous Engineering Autopilot Cycle (`POST /api/matters/:id/autopilot/run`):
   * - Reads attached Feishu screenshots (`localImage`) + checks `git log` regressions + `bytedcli` real logs
   * - Operates inside an isolated Git Worktree when fixing code / running tests / building SCM / deploying PPE
   * - STRICT SAFETY HARD REDLINES: NEVER deploys prod (`prod_approval` ALWAYS stops for human), NEVER commits financial/approval ops
   * - On external blockers (`ENV_NO_AUTH_ERR` / missing capture) in `'autopilot'` mode: auto-sends concise Feishu request
   *   and arms relay auto-resume (`auto_requested: true`) so colleague's reply automatically wakes up and finishes PPE deploy!
   */
  async runAutopilotCycle(
    matterId: string,
    opts: { repos?: string[]; triggerNote?: string; resumeFromBlocker?: boolean; sync?: boolean } = {},
  ): Promise<{ ok: boolean; matter: Matter | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const tsStart = this.now();
    const effectiveMode = this.getEffectiveAutopilotMode(existing);
    const recentMsgs = this.db.listSessionMessages(existing.origin_session_key, 16);
    const evidenceItems = existing.evidence ?? [];
    const citedSourceIds = new Set(
      evidenceItems.map((e) => e.source_id).filter((x): x is string => Boolean(x)),
    );
    const evidenceTextLow = evidenceItems
      .map((e) => `${e.title ?? ''} ${e.snippet ?? ''} ${e.url ?? ''}`)
      .join(' ')
      .toLowerCase();
    const fullContextLow = [
      existing.origin_title,
      existing.title,
      existing.judgment,
      existing.investigation_goal ?? '',
      evidenceTextLow,
      opts.triggerNote ?? '',
      ...recentMsgs.map((m) => m.content),
    ]
      .join(' ')
      .toLowerCase();

    const availRepos = this.listAvailableInvestigationRepos();
    const explicitRepos = (opts.repos ?? []).map((r) => r.trim()).filter(Boolean);
    const baseRepoNames =
      explicitRepos.length > 0
        ? explicitRepos
        : existing.investigation_repos && existing.investigation_repos.length > 0
          ? existing.investigation_repos
          : this.inferCaseActionDefaults({
              contextText: fullContextLow,
              title: existing.title,
              judgment: existing.judgment,
              followUpPlan: existing.follow_up_plan ?? [],
              evidence: evidenceItems,
            }).investigation_repos;

    // Ensure any repo explicitly cited by memory/knowledge `evidence` is included as a candidate
    // unless the caller explicitly passed `opts.repos` to override.
    const rawRepoSet = new Set<string>(baseRepoNames);
    if (explicitRepos.length === 0 && citedSourceIds.size > 0) {
      for (const r of availRepos) {
        if (r.source_id && citedSourceIds.has(r.source_id)) {
          rawRepoSet.add(r.name);
        }
      }
    }
    const rawRepoNames = [...rawRepoSet];

    // Score & rank repos against memory citations + full session messages + URLs so the primary isolated
    // Git Worktree is ALWAYS created on the actual target repo (e.g. `dev_platform` when cited by memory,
    // or `ugflow-platform` for `ugflow-resource` URLs), never an alphabetical first repo like `supamec-harness-aiden`!
    const genericTokens = new Set(['platform', 'service', 'server', 'monorepo', 'common', 'client']);
    const scoreRepoForTask = (r: {
      name: string;
      path: string;
      keywords: string[];
      source_id?: string;
      title?: string;
    }): number => {
      let score = 0;
      const nameLow = r.name.toLowerCase();
      if (r.source_id && citedSourceIds.has(r.source_id)) score += 300;
      if (nameLow.length >= 3 && evidenceTextLow.includes(nameLow)) score += 180;
      if (nameLow.length >= 3 && fullContextLow.includes(nameLow)) score += 100;
      for (const tok of nameLow.split(/[-_./]+/).filter((t) => t.length >= 4)) {
        if (fullContextLow.includes(tok)) {
          score += genericTokens.has(tok) ? 10 : 35;
        }
      }
      for (const kw of r.keywords) {
        const k = kw.toLowerCase().trim();
        if (k.length >= 2 && fullContextLow.includes(k)) score += 20;
      }
      if (r.title) {
        for (const tok of r.title.toLowerCase().split(/[\s|,/()（）[\]-]+/).filter((t) => t.length >= 4)) {
          if (!genericTokens.has(tok) && fullContextLow.includes(tok)) score += 20;
        }
      }
      return score;
    };
    const resolvedRepos = rawRepoNames
      .map((n) => availRepos.find((r) => r.name.toLowerCase() === n.toLowerCase()))
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => scoreRepoForTask(b) - scoreRepoForTask(a));
    const repoNames = resolvedRepos.length > 0 ? resolvedRepos.map((r) => r.name) : rawRepoNames;

    // Strip any dangling unfinished "正在…" start banner from a previously interrupted cycle before appending new start
    const cleanPrevTimeline = (existing.autopilot_timeline ?? []).filter(
      (ev, idx, arr) =>
        !(idx === arr.length - 1 && /正在自主排查|正在自动看图|正在续跑修复/.test(ev.label)),
    );
    const initialTimeline: AutopilotTimelineEntry[] = [
      ...cleanPrevTimeline,
      {
        at: tsStart,
        kind: opts.resumeFromBlocker ? ('relay_resume' as const) : ('investigate' as const),
        label: opts.resumeFromBlocker
          ? '⚡ 阻塞已响应，Autopilot 正在续跑修复与 PPE 发布…'
          : `🚀 Autopilot 正在自主排查、隔离区修复与 PPE 构包${resolvedRepos[0] ? `（主仓 ${resolvedRepos[0].name}）` : ''}…`,
        ...(opts.triggerNote ? { detail: opts.triggerNote.slice(0, 140) } : {}),
      },
    ];

    // Transition synchronously BEFORE the first `await` so async 202 callers immediately observe `status: 'investigating'`!
    let runningMatter = this.db.upsertMatter({
      ...existing,
      is_task: true,
      status: 'investigating',
      task_stage: 'investigating',
      autopilot_blocker: opts.resumeFromBlocker ? null : existing.autopilot_blocker ?? null,
      investigation_repos: repoNames,
      autopilot_timeline: initialTimeline.slice(-20),
      updated_at: tsStart,
    });
    this.bus.emit({ type: 'matter.updated', matter: runningMatter });

    const sessionImages = await this.ensureSessionImagesDownloaded(existing.origin_session_key);
    logInfo('autopilot', 'Starting runAutopilotCycle', {
      matterId: existing.id,
      title: existing.title,
      mode: effectiveMode,
      repos: repoNames.join(','),
      images: sessionImages.length,
      resumeFromBlocker: Boolean(opts.resumeFromBlocker),
    });
    if (sessionImages.length > 0) {
      const withVisionTimeline: AutopilotTimelineEntry[] = [
        ...cleanPrevTimeline,
        { at: tsStart, kind: 'vision' as const, label: `👁️ 读取 ${sessionImages.length} 张飞书原图截图` },
        initialTimeline[initialTimeline.length - 1]!,
      ];
      runningMatter = this.db.upsertMatter({
        ...runningMatter,
        autopilot_timeline: withVisionTimeline.slice(-20),
        updated_at: tsStart,
      });
      this.bus.emit({ type: 'matter.updated', matter: runningMatter });
    }

    // Create/reuse an isolated Git Worktree for safe code edits & tests (never touch user's main branch!)
    let execCwd = resolvedRepos[0]?.path || this.getWorkspaceDir();
    let worktreeKey = existing.investigation_report?.worktree_session_key ?? null;
    if (worktreeKey && resolvedRepos[0]?.path) {
      const prevWtSess = this.db.getSession(worktreeKey);
      const prevRepoPath = typeof prevWtSess?.metadata?.repo_path === 'string' ? prevWtSess.metadata.repo_path : '';
      if (prevRepoPath && prevRepoPath !== resolvedRepos[0].path) {
        const prevRepoObj = availRepos.find((r) => r.path === prevRepoPath);
        const prevStillSelected = repoNames.some(
          (n) => n.toLowerCase() === basename(prevRepoPath).toLowerCase(),
        );
        if (
          !prevStillSelected ||
          scoreRepoForTask(resolvedRepos[0]) > (prevRepoObj ? scoreRepoForTask(prevRepoObj) : 0)
        ) {
          worktreeKey = null;
        }
      }
    }
    let autopilotSandbox: 'read-only' | 'workspace-write' = 'workspace-write';
    if (
      !worktreeKey &&
      resolvedRepos[0]?.path &&
      this.worktree &&
      existsSync(join(resolvedRepos[0].path, '.git'))
    ) {
      const repoPath = resolvedRepos[0].path;
      const slug = `autopilot-${existing.id.replace(/[^a-zA-Z0-9_-]+/g, '').slice(-8)}-${tsStart.toString(36)}`;
      const wtPath = join(this.worktreeRoot, slug);
      const branchName = `ghost/${slug}`;
      try {
        const baseBranch = await this.detectDefaultBaseBranch(repoPath);
        await this.worktree.create(repoPath, wtPath, baseBranch, branchName);
        if (existsSync(wtPath)) {
          execCwd = wtPath;
          worktreeKey = `codex:wt_${slug}`;
          this.db.upsertSession(
            {
              session_key: worktreeKey,
              kind: 'codex',
              subkind: 'twin_worktree',
              title: `自动修复：${existing.title.slice(0, 26)}`,
              subtitle: `${basename(repoPath)} · ${branchName}`,
              metadata: {
                cwd: wtPath,
                repo_path: repoPath,
                branch: branchName,
                sandbox_mode: 'workspace-write',
                matter_id: existing.id,
              },
              last_activity_at: tsStart,
            },
            tsStart,
          );
          // Immediately persist `worktree_session_key` onto `runningMatter` so even if the process restarts
          // or is interrupted mid-turn, the Worktree is NEVER orphaned into fake "后台运行中"!
          runningMatter = this.db.upsertMatter({
            ...runningMatter,
            investigation_report: runningMatter.investigation_report
              ? { ...runningMatter.investigation_report, worktree_session_key: worktreeKey }
              : {
                  summary: runningMatter.judgment,
                  root_cause: runningMatter.judgment,
                  findings: [],
                  next_steps: [],
                  repos_checked: repoNames,
                  completed_at: tsStart,
                  worktree_session_key: worktreeKey,
                },
            updated_at: tsStart,
          });
          this.bus.emit({ type: 'matter.updated', matter: runningMatter });
          logInfo('autopilot', 'Created isolated worktree', {
            matterId: existing.id,
            repo: basename(repoPath),
            branch: branchName,
            wtPath,
          });
        }
      } catch (err) {
        // NEVER silently mutate user's main branch if worktree creation fails
        autopilotSandbox = 'read-only';
        logWarn('autopilot', 'Isolated worktree creation failed; falling back to read-only', {
          matterId: existing.id,
          repoPath,
          ...formatErrorMeta(err),
        });
      }
    } else if (worktreeKey) {
      const wtSess = this.db.getSession(worktreeKey);
      const wtCwd = typeof wtSess?.metadata?.cwd === 'string' ? wtSess.metadata.cwd : '';
      if (wtCwd && existsSync(wtCwd)) execCwd = wtCwd;
    }

    const convoBlock = recentMsgs
      .map((m) => `[${m.role} | ${m.sender_name || m.role}] ${m.content.slice(0, 320)}`)
      .join('\n');
    const crossChat = this.collectCrossChatClues(existing);
    const repoBlock =
      resolvedRepos.length > 0
        ? resolvedRepos.map((r) => `- **${r.name}**: \`${r.path}\``).join('\n')
        : `- 默认工作区: \`${this.getWorkspaceDir()}\``;

    const autopilotPrompt = [
      '# SupaMec v8.0 自主工程托管任务（Autonomous Engineering Autopilot）',
      `当前托管模式：**${effectiveMode}**（允许在隔离工作区 \`${execCwd}\` 内端到端排查、改代码、跑测试、构 SCM 测试包并部署 PPE 测试泳道）。`,
      '',
      '## 严格安全红线（绝对不可违反）',
      '1. **绝不修改或发布线上生产环境（prod / 线上流量）**！只允许构建 SCM 测试包并部署到 PPE 测试泳道（`ppe_*`）；若必须动线上 prod，立即停止并输出 `outcome: "needs_human_approval"` + `blocker.kind: "prod_approval"`。',
      '2. **严禁直接调用 `lark-cli` 发送飞书消息**：如需向同事要权限/抓包或在部署后通知对方，把文案填在 `blocker.request_message` 或 `notify_message` 中，由 SupaMec 审计门禁统一执行发送与接力！',
      '3. **不要给人类派手动活**：能自己查的自己查完，能自己改的代码在当前隔离工作区直接改完并跑通测试，能并行先构 SCM 测试包的先构出来！',
      '',
      '## 资深研发排查与修复 SOP',
      ...(sessionImages.length > 0
        ? [`1. **先读附带的 ${sessionImages.length} 张飞书截图 (localImage)**，提取精确剧本 ID、\`ppe_*\` 泳道名、URL 与报错信息。`]
        : ['1. 从对话上下文提取精确 ID、`ppe_*` 泳道名与报错线索。']),
      '2. 优先在代码仓查 `git log -n 20 --stat` 定位近期回归改动，结合 `bytedcli` 查真实日志与泳道状态。',
      '3. 定位明确后：直接在隔离工作区改代码 → 跑通单元测试 → push 临时分支 → 调 `bytedcli` 构 SCM 包并部署 PPE。',
      '4. 若遇 `ENV_NO_AUTH_ERR`（缺泳道操作员权限）或确实缺复现 LogID：**一边把能先构的 SCM 测试包构出来**，一边输出 `outcome: "blocked_external"` + 精准的 `blocker.request_message`（指明要给谁加什么权限）与 `resume_instruction`。',
      '',
      '## 任务背景',
      `- 事项：${existing.title}`,
      `- 来源群/会话：${existing.origin_title} (${existing.origin_session_key})`,
      ...(existing.ppe_env ? [`- 已知 PPE 泳道：${existing.ppe_env}`] : []),
      ...(existing.autopilot_blocker
        ? [
            `- 上一轮卡点：${existing.autopilot_blocker.summary}`,
            ...(existing.autopilot_blocker.resume_instruction
              ? [`- 续跑指令：${existing.autopilot_blocker.resume_instruction}`]
              : []),
          ]
        : []),
      ...(opts.triggerNote ? [`- 本轮新触发消息：${opts.triggerNote}`] : []),
      '',
      '## 关联代码仓库',
      repoBlock,
      '',
      '## 会话上下文',
      convoBlock || '(无)',
      ...(crossChat ? ['', '## 跨会话线索', crossChat] : []),
      '',
      '## 必须输出的结构化结果',
      '<autopilot_result>{"outcome":"resolved_and_deployed_ppe|code_ready_awaiting_deploy|blocked_external|needs_human_approval|investigated","summary":"1-2句核心进展","detail":"详细改动/测试/构包/PPE状态","ppe_env":"ppe_xxx或留空","files_changed":0,"tests_passed":"如 10/10","blocker":{"kind":"missing_permission|missing_info|prod_approval|manual_decision","summary":"具体卡点","target_person":"负责人姓名","request_message":"发给群里要权限或抓包的简洁本人口吻消息","resume_instruction":"对方回复后怎么续跑"},"notify_message":"PPE部署验证通过后通知对方复测的消息"}</autopilot_result>',
    ].join('\n');

    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-auto-${tsStart}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);

    try {
      const sess =
        this.db.getSession(existing.origin_session_key) ??
        this.db.upsertSession(
          {
            session_key: existing.origin_session_key,
            kind: existing.origin_session_key.startsWith('lark:') ? 'lark' : 'topic',
            subkind: 'group',
            title: existing.origin_title || existing.title,
            last_activity_at: tsStart,
          },
          tsStart,
        );

      const outcome = await this.withChatTurnLock(sess.session_key, async () => {
        const threadState = this.resolveSessionThread(sess);
        const res = await this.runSessionCodexTurn({
          sessionKey: sess.session_key,
          sessionTitle: `🚀 自动推进：${existing.title}`,
          prompt: autopilotPrompt,
          fallbackFreshPrompt: autopilotPrompt,
          developerInstructions:
            '你是自主工程交付专家。先看截图再查 git log 与真实日志，直接在隔离工作区完成修代码、跑测试、构 SCM 与 PPE 发布（严禁碰线上 prod，严禁直接发飞书消息），必须输出 <autopilot_result> JSON。',
          userText: `${existing.title} ${opts.triggerNote ?? ''}`.trim(),
          cwd: execCwd,
          imagePaths: sessionImages,
          sandboxMode: autopilotSandbox,
          networkAccess: true,
          threadId: threadState.threadId,
          persistThread: true,
          effort: 'high',
          taskKind: 'code',
          timeoutMs: 600_000,
          env: guardedEnv,
        });
        if (res.threadId && !res.interrupted) {
          this.persistSessionThread(sess.session_key, res.threadId, threadState.turns);
        }
        return res;
      });
      this.consumeInterceptedProposals(proposalPath);

      const hasStructuredAutopilotOut = /<autopilot_result>[\s\S]*?<\/autopilot_result>/i.test(
        outcome.rawText || '',
      );
      if (outcome.interrupted && !hasStructuredAutopilotOut) {
        const nowStop = this.now();
        const elapsedSec = Math.max(1, Math.round((nowStop - tsStart) / 1000));
        logWarn('autopilot', 'Autopilot turn interrupted or timed out', {
          matterId: existing.id,
          turnId: outcome.turnId,
          elapsedSec,
          worktreeKey,
          traceSummary: outcome.traceSummary,
        });
        const cleanTracesStop = this.extractCleanHumanTraceSteps(outcome.turnId);
        const partialSnippet = (outcome.rawText || '').trim().slice(0, 600);
        const stopSummary = `本轮推进执行 ${elapsedSec}s 后超时或被中断，已保留隔离工作区现场，点「继续自动推进」可接着完成`;
        const restored = this.db.upsertMatter({
          ...runningMatter,
          status: 'pending_approval',
          task_stage: 'working',
          autopilot_blocker: {
            kind: 'manual_decision',
            summary: stopSummary,
            auto_requested: false,
            resume_instruction: '接着上轮已改好的隔离工作区代码继续完成测试、提交、SCM 构包与 PPE 发布',
          },
          autopilot_timeline: [
            ...(runningMatter.autopilot_timeline ?? []),
            {
              at: nowStop,
              kind: 'blocked' as const,
              label: `⏱️ ${stopSummary}`,
              ...(outcome.traceSummary ? { detail: outcome.traceSummary.slice(0, 140) } : {}),
            },
          ].slice(-20),
          investigation_report: {
            summary: runningMatter.investigation_report?.summary || stopSummary,
            root_cause: runningMatter.investigation_report?.root_cause || partialSnippet || stopSummary,
            findings: runningMatter.investigation_report?.findings ?? [],
            next_steps: runningMatter.investigation_report?.next_steps ?? [],
            repos_checked: repoNames,
            completed_at: nowStop,
            turn_id: outcome.turnId,
            worktree_session_key: worktreeKey,
          },
          turn_id: outcome.turnId,
          updated_at: nowStop,
        });
        this.bus.emit({ type: 'matter.updated', matter: restored });

        const { message: stopMsg } = this.db.upsertSessionMessage({
          session_key: sess.session_key,
          ext_id: `ap_stop_${restored.id}_${nowStop}`,
          role: 'whisper_twin',
          sender_name: '🚀 Autopilot 工程分身',
          content: partialSnippet
            ? `**⏱️ ${stopSummary}**\n\n已产出的阶段进度：\n${partialSnippet}`
            : `**⏱️ ${stopSummary}**`,
          rich_meta: {
            matter_id: restored.id,
            partner_mode: true,
            turn_id: outcome.turnId,
            ...(outcome.traceSummary ? { trace_summary: outcome.traceSummary } : {}),
            ...(cleanTracesStop.length > 0 ? { trace_steps: cleanTracesStop } : {}),
            ...(worktreeKey ? { worktree_session_key: worktreeKey } : {}),
          },
          created_at: nowStop,
        });
        this.bus.emit({ type: 'message.created', session_key: sess.session_key, message: stopMsg });
        return { ok: false, matter: restored, error: 'interrupted' };
      }

      const parsed = this.parseAutopilotResult(outcome.rawText || '');
      const nowEnd = this.now();
      const timeline = [...(runningMatter.autopilot_timeline ?? [])];
      if (parsed.files_changed || parsed.tests_passed) {
        timeline.push({
          at: nowEnd,
          kind: 'code_fix',
          label: `⌨️ 隔离区代码已修改${parsed.files_changed ? ` (${parsed.files_changed} 文件)` : ''}${parsed.tests_passed ? ` · 测试 ${parsed.tests_passed} 通过` : ''}`,
        });
      }

      let nextBlocker: AutopilotBlocker | null = null;
      let nextStage: TaskStage = 'working';
      let nextDraft = existing.draft_text;
      const canSendFeishu = existing.origin_session_key.startsWith('lark:');

      if (parsed.outcome === 'needs_human_approval' || parsed.blocker?.kind === 'prod_approval') {
        nextBlocker = {
          kind: parsed.blocker?.kind ?? 'prod_approval',
          summary: parsed.blocker?.summary || parsed.summary,
          target_person: parsed.blocker?.target_person ?? null,
          resume_instruction: parsed.blocker?.resume_instruction ?? null,
          auto_requested: false,
        };
        timeline.push({
          at: nowEnd,
          kind: 'blocked',
          label: `🔴 触发红线/需你拍板：${nextBlocker.summary}`,
        });
      } else if (parsed.outcome === 'blocked_external' && parsed.blocker) {
        const reqText = parsed.blocker.request_message?.trim() || '';
        const touchesHardRedline = /(?:线上|prod|生产环境|资金|付款|赔偿|审批通过)/i.test(reqText);
        if (effectiveMode === 'auto' && canSendFeishu && reqText && !touchesHardRedline) {
          const sendRes = await this.handleSessionMessage(existing.origin_session_key, {
            mode: 'send_as_me',
            confirm_direct_send: true,
            text: reqText,
            via: 'web',
          });
          if (sendRes.ok) {
            nextBlocker = {
              kind: parsed.blocker.kind,
              summary: parsed.blocker.summary,
              target_person: parsed.blocker.target_person ?? null,
              target_chat_id: existing.origin_session_key.slice('lark:'.length),
              requested_at: nowEnd,
              auto_requested: true,
              resume_instruction: parsed.blocker.resume_instruction ?? null,
            };
            nextStage = 'waiting';
            timeline.push({
              at: nowEnd,
              kind: 'ask_help',
              label: `📨 已自动向群里发出求助/要权限，等待回复后自动续跑`,
              detail: reqText.slice(0, 140),
            });
          } else {
            nextBlocker = {
              kind: parsed.blocker.kind,
              summary: `${parsed.blocker.summary}（自动发送失败，待你确认发送）`,
              target_person: parsed.blocker.target_person ?? null,
              resume_instruction: parsed.blocker.resume_instruction ?? null,
              auto_requested: false,
            };
            nextDraft = reqText;
          }
        } else {
          nextBlocker = {
            kind: parsed.blocker.kind,
            summary: parsed.blocker.summary,
            target_person: parsed.blocker.target_person ?? null,
            resume_instruction: parsed.blocker.resume_instruction ?? null,
            auto_requested: false,
          };
          if (reqText) nextDraft = reqText;
          timeline.push({
            at: nowEnd,
            kind: 'blocked',
            label: `🟡 遇外部阻塞（待你一键发群要权限/线索）：${parsed.blocker.summary}`,
          });
        }
      } else if (parsed.outcome === 'resolved_and_deployed_ppe') {
        timeline.push({
          at: nowEnd,
          kind: 'build_ppe',
          label: `📦 已构建并部署到 PPE${parsed.ppe_env ? ` (${parsed.ppe_env})` : ''}`,
        });
        const notifyText = parsed.notify_message?.trim() || '';
        if (effectiveMode === 'auto' && canSendFeishu && notifyText) {
          const sendRes = await this.handleSessionMessage(existing.origin_session_key, {
            mode: 'send_as_me',
            confirm_direct_send: true,
            text: notifyText,
            via: 'web',
          });
          if (sendRes.ok) {
            nextStage = 'waiting';
            nextBlocker = null;
            timeline.push({
              at: nowEnd,
              kind: 'notify',
              label: '💬 已自动通知对方复测，等待确认恢复后自动闭环',
              detail: notifyText.slice(0, 120),
            });
          } else {
            nextDraft = notifyText;
            nextBlocker = {
              kind: 'manual_decision',
              summary: 'PPE 已发布就绪，待你确认通知对方复测',
              auto_requested: false,
            };
          }
        } else {
          if (notifyText) nextDraft = notifyText;
          nextBlocker = {
            kind: 'manual_decision',
            summary: `PPE${parsed.ppe_env ? ` (${parsed.ppe_env})` : ''} 已发布就绪，待你确认通知对方复测`,
            auto_requested: false,
          };
        }
      } else {
        timeline.push({
          at: nowEnd,
          kind: 'investigate',
          label: `📋 ${parsed.summary.slice(0, 110)}`,
        });
      }

      const cleanTraces = this.extractCleanHumanTraceSteps(outcome.turnId);
      const updated = this.db.upsertMatter({
        ...runningMatter,
        status: 'pending_approval',
        task_stage: nextStage,
        recommended_action: 'investigated',
        judgment: parsed.summary,
        draft_text: nextDraft,
        ppe_env: parsed.ppe_env ?? existing.ppe_env ?? null,
        autopilot_blocker: nextBlocker,
        autopilot_timeline: timeline.slice(-20),
        investigation_report: {
          summary: parsed.summary,
          root_cause: parsed.detail,
          findings: existing.investigation_report?.findings ?? [],
          next_steps: [],
          suggested_reply: nextDraft || undefined,
          repos_checked: repoNames,
          completed_at: nowEnd,
          turn_id: outcome.turnId,
          worktree_session_key: worktreeKey,
        },
        turn_id: outcome.turnId,
        updated_at: nowEnd,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });

      const { message: autoMsg } = this.db.upsertSessionMessage({
        session_key: sess.session_key,
        ext_id: `ap_${updated.id}_${nowEnd}`,
        role: 'whisper_twin',
        sender_name: '🚀 Autopilot 工程分身',
        content: `**${parsed.summary}**\n\n${parsed.detail}`,
        rich_meta: {
          matter_id: updated.id,
          partner_mode: true,
          turn_id: outcome.turnId,
          ...(outcome.traceSummary ? { trace_summary: outcome.traceSummary } : {}),
          ...(cleanTraces.length > 0 ? { trace_steps: cleanTraces } : {}),
          ...(worktreeKey ? { worktree_session_key: worktreeKey } : {}),
          ...(nextDraft && nextBlocker && !nextBlocker.auto_requested ? { suggested_reply: nextDraft } : {}),
        },
        created_at: nowEnd,
      });
      this.bus.emit({ type: 'message.created', session_key: sess.session_key, message: autoMsg });

      logInfo('autopilot', 'Completed runAutopilotCycle', {
        matterId: updated.id,
        outcome: parsed.outcome,
        mode: effectiveMode,
        ppeEnv: updated.ppe_env ?? '',
        blocker: updated.autopilot_blocker?.kind ?? 'none',
        durationSec: Math.round((nowEnd - tsStart) / 1000),
      });
      return { ok: true, matter: updated };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const nowErr = this.now();
      logError('autopilot', 'runAutopilotCycle threw exception', {
        matterId: existing.id,
        ...formatErrorMeta(err),
      });
      const errSummary = `自动推进遇异常：${errMsg.slice(0, 120)}`;
      const restored = this.db.upsertMatter({
        ...runningMatter,
        status: 'pending_approval',
        task_stage: 'working',
        autopilot_blocker: {
          kind: 'manual_decision',
          summary: errSummary,
          auto_requested: false,
          resume_instruction: '接着完成代码排查、隔离区修复与 PPE 构包发布',
        },
        autopilot_timeline: [
          ...(runningMatter.autopilot_timeline ?? []),
          {
            at: nowErr,
            kind: 'blocked' as const,
            label: `⚠️ ${errSummary}`,
          },
        ].slice(-20),
        ...(worktreeKey
          ? {
              investigation_report: runningMatter.investigation_report
                ? { ...runningMatter.investigation_report, worktree_session_key: worktreeKey }
                : {
                    summary: errSummary,
                    root_cause: errSummary,
                    findings: [],
                    next_steps: [],
                    repos_checked: repoNames,
                    completed_at: nowErr,
                    worktree_session_key: worktreeKey,
                  },
            }
          : {}),
        updated_at: nowErr,
      });
      this.bus.emit({ type: 'matter.updated', matter: restored });

      if (this.db.getSession(existing.origin_session_key)) {
        const { message: errChatMsg } = this.db.upsertSessionMessage({
          session_key: existing.origin_session_key,
          ext_id: `ap_err_${restored.id}_${nowErr}`,
          role: 'whisper_twin',
          sender_name: '🚀 Autopilot 工程分身',
          content: `**⚠️ ${errSummary}**\n\n点上方「🚀 继续自动推进」可重新接力执行。`,
          rich_meta: {
            matter_id: restored.id,
            partner_mode: true,
            ...(worktreeKey ? { worktree_session_key: worktreeKey } : {}),
          },
          created_at: nowErr,
        });
        this.bus.emit({
          type: 'message.created',
          session_key: existing.origin_session_key,
          message: errChatMsg,
        });
      }
      return { ok: false, matter: restored, error: errMsg };
    }
  }

  /**
   * 1-click user approval for a blocked Autopilot request (in `review` / `auto_work` modes):
   * sends the permission/info request to Feishu AND arms `auto_requested: true` so the moment
   * the colleague replies, Autopilot wakes up automatically and completes the PPE deployment!
   */
  async approveBlockerAndRelay(
    matterId: string,
    opts: { customMessage?: string } = {},
  ): Promise<{ ok: boolean; matter: Matter | null; error?: string }> {
    const existing = this.db.getMatter(matterId);
    if (!existing) return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    const text = stripOutboundWatermarks((opts.customMessage ?? existing.draft_text ?? '').trim());
    if (!text) return { ok: false, matter: existing, error: 'request message is empty' };
    if (!existing.origin_session_key.startsWith('lark:')) {
      return { ok: false, matter: existing, error: 'not a Feishu session' };
    }

    const sendRes = await this.handleSessionMessage(existing.origin_session_key, {
      mode: 'send_as_me',
      confirm_direct_send: true,
      text,
      via: 'web',
    });
    if (!sendRes.ok) {
      return { ok: false, matter: existing, error: sendRes.error || 'send_failed' };
    }

    const ts = this.now();
    const curBlocker = existing.autopilot_blocker;
    const nextBlocker: AutopilotBlocker = {
      kind: curBlocker?.kind ?? 'missing_info',
      summary: curBlocker?.summary || '已向群里发出求助，等待对方回复后自动续跑',
      target_person: curBlocker?.target_person ?? null,
      target_chat_id: existing.origin_session_key.slice('lark:'.length),
      requested_at: ts,
      auto_requested: true,
      resume_instruction: curBlocker?.resume_instruction ?? null,
    };
    const updated = this.db.upsertMatter({
      ...existing,
      status: 'pending_approval',
      is_task: true,
      task_stage: 'waiting',
      autopilot_blocker: nextBlocker,
      autopilot_timeline: [
        ...(existing.autopilot_timeline ?? []),
        {
          at: ts,
          kind: 'ask_help' as const,
          label: '📨 已发出求助/要权限并开启自动接力，对方一回复自动续跑',
          detail: text.slice(0, 140),
        },
      ].slice(-20),
      updated_at: ts,
    });
    this.bus.emit({ type: 'matter.updated', matter: updated });
    return { ok: true, matter: updated };
  }

  hasActiveTurnForSession(sessionKey: string): boolean {
    if (!sessionKey) return false;
    if (this.chatTurnQueues.has(sessionKey)) return true;
    if (this.appServer?.getActiveLanes().some((l) => l.session_key === sessionKey)) return true;
    return false;
  }

  /**
   * Startup & on-demand reconciliation for Autopilot / Task integrity:
   * 1) Re-attaches orphan `codex:wt_autopilot-*` (`twin_worktree`) sessions back to their parent Matter
   *    so interrupted worktrees never appear as fake unlinked "⚙️ 后台运行中" items.
   * 2) Resets stale `status === 'investigating'` matters and replaces dangling "正在自主排查…" start
   *    timeline chips when no turn is actually running, exposing a clear 1-click resume blocker.
   * 3) Re-ranks `investigation_repos` when knowledge `evidence` cites a specific repo so resumed cycles
   *    target the right primary repository (e.g. `dev_platform` over alphabetical `supamec-harness-aiden`).
   */
  reconcileStaleAutopilotState(opts: { isStartup?: boolean } = {}): {
    relinkedWorktrees: number;
    recoveredInterrupted: number;
  } {
    const ts = this.now();
    const allMatters = this.db.listMatters({ limit: 300 });
    const codingSessions = this.db
      .listSessions({ filter: 'codex', includeHidden: true, limit: 200 })
      .filter((s) => s.subkind === 'twin_worktree');

    let relinkedWorktrees = 0;
    let recoveredInterrupted = 0;

    // 1. Re-link orphaned `twin_worktree` sessions back onto their parent Matter
    for (const wt of codingSessions) {
      const metaMatterId =
        typeof wt.metadata?.matter_id === 'string' && wt.metadata.matter_id.trim()
          ? wt.metadata.matter_id.trim()
          : '';
      const slugMatch = wt.session_key.match(/^codex:wt_autopilot-([a-zA-Z0-9_-]+)-[a-z0-9]+$/);
      const idSuffix = slugMatch?.[1] ?? '';

      let parent: Matter | undefined;
      if (metaMatterId) {
        parent = allMatters.find((m) => m.id === metaMatterId);
      }
      if (!parent && idSuffix) {
        parent = allMatters.find(
          (m) => m.id.replace(/[^a-zA-Z0-9_-]+/g, '').slice(-8) === idSuffix,
        );
      }
      if (!parent) {
        parent = allMatters.find(
          (m) =>
            wt.title === `自动修复：${m.title.slice(0, 26)}` ||
            wt.title === `修复：${m.title.slice(0, 28)}`,
        );
      }
      if (!parent) continue;

      // Stamp `matter_id` into worktree session metadata for O(1) lookup henceforth
      if (wt.metadata?.matter_id !== parent.id) {
        this.db.upsertSession(
          {
            session_key: wt.session_key,
            metadata: { ...(wt.metadata ?? {}), matter_id: parent.id },
          },
          wt.last_activity_at || ts,
        );
      }

      const alreadyLinked =
        parent.investigation_report?.worktree_session_key === wt.session_key ||
        (parent.task_steps ?? []).some((st) => st.worktree_session_key === wt.session_key);
      if (!alreadyLinked && !parent.investigation_report?.worktree_session_key) {
        const repoPath = typeof wt.metadata?.repo_path === 'string' ? wt.metadata.repo_path : '';
        const patched = this.db.upsertMatter({
          ...parent,
          investigation_report: parent.investigation_report
            ? { ...parent.investigation_report, worktree_session_key: wt.session_key }
            : {
                summary: parent.judgment,
                root_cause: parent.judgment,
                findings: [],
                next_steps: [],
                repos_checked: repoPath ? [basename(repoPath)] : (parent.investigation_repos ?? []),
                completed_at: parent.updated_at,
                worktree_session_key: wt.session_key,
              },
          updated_at: parent.updated_at,
        });
        const idx = allMatters.findIndex((x) => x.id === parent!.id);
        if (idx >= 0) allMatters[idx] = patched;
        this.bus.emit({ type: 'matter.updated', matter: patched });
        relinkedWorktrees += 1;
      }
    }

    // 2. Recover stale `investigating` matters & dangling unfinished "正在…" Autopilot timelines
    const availRepos = this.listAvailableInvestigationRepos();
    for (const m of allMatters) {
      if (m.status === 'dismissed' || m.task_stage === 'resolved') continue;
      const isLiveRunning = opts.isStartup ? false : this.hasActiveTurnForSession(m.origin_session_key);
      if (isLiveRunning) continue;

      const tl = m.autopilot_timeline ?? [];
      const lastEntry = tl.length > 0 ? tl[tl.length - 1] : null;
      const hasDanglingStart = Boolean(
        lastEntry && /正在自主排查|正在自动看图|正在续跑修复/.test(lastEntry.label),
      );
      const isStaleInvestigating = m.status === 'investigating';
      if (!isStaleInvestigating && !hasDanglingStart) continue;

      // Re-rank repos if memory evidence cites a primary repo so the next resume targets it first
      let nextRepos = m.investigation_repos ?? [];
      const citedIds = new Set(
        (m.evidence ?? []).map((e) => e.source_id).filter((x): x is string => Boolean(x)),
      );
      if (citedIds.size > 0) {
        const citedRepoNames = availRepos
          .filter((r) => r.source_id && citedIds.has(r.source_id))
          .map((r) => r.name);
        if (citedRepoNames.length > 0) {
          const rest = nextRepos.filter(
            (n) => !citedRepoNames.some((c) => c.toLowerCase() === n.toLowerCase()),
          );
          nextRepos = [...citedRepoNames, ...rest];
        }
      }

      const nextTimeline = hasDanglingStart
        ? [
            ...tl,
            {
              at: ts,
              kind: 'blocked' as const,
              label: '⏹️ 上轮自动推进因重启或中断未跑完，点「继续自动推进」可接着执行',
            },
          ].slice(-20)
        : tl;

      const nextBlocker: AutopilotBlocker | null =
        m.autopilot_blocker ??
        (hasDanglingStart
          ? {
              kind: 'manual_decision',
              summary: '上轮自动推进中途中断未跑完，点右侧「继续自动推进」可接着执行',
              auto_requested: false,
              resume_instruction: '接着完成代码排查、隔离区修复、测试与 PPE 构包发布',
            }
          : null);

      const healed = this.db.upsertMatter({
        ...m,
        status: isStaleInvestigating ? 'pending_approval' : m.status,
        ...(m.is_task
          ? {
              task_stage:
                m.task_stage === 'investigating' || !m.task_stage ? 'working' : m.task_stage,
            }
          : {}),
        investigation_repos: nextRepos,
        autopilot_timeline: nextTimeline,
        autopilot_blocker: nextBlocker,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: healed });
      recoveredInterrupted += 1;
    }

    return { relinkedWorktrees, recoveredInterrupted };
  }

  /**
   * Creates or focuses a dedicated `topic:<slug>` Project / Issue Agent Session bound to
   * background Feishu chats, repos/services, or topic keywords.
   */
  spawnTopicSession(opts: {
    title: string;
    summary?: string;
    chat_id?: string;
    chat_ids?: string[];
    origin_session_key?: string;
    matter_id?: string;
    service_ids?: string[];
    keywords?: string[];
    slug?: string;
  }): SessionSummary {
    const ts = this.now();
    const cleanTitle = opts.title.trim() || '专项推进';
    const baseSlug =
      (opts.slug?.trim() ||
        cleanTitle
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 30) ||
        'topic') +
      '-' +
      ts.toString(36).slice(-4);
    const sessionKey = baseSlug.startsWith('topic:') ? baseSlug : `topic:${baseSlug}`;
    const chatIds = [
      ...new Set([
        ...(opts.chat_ids ?? []),
        ...(opts.chat_id ? [opts.chat_id] : []),
        ...(opts.origin_session_key?.startsWith('lark:')
          ? [opts.origin_session_key.slice('lark:'.length)]
          : []),
      ].filter(Boolean)),
    ];
    const keywords = [
      ...new Set([
        ...(opts.keywords ?? []),
        ...cleanTitle
          .split(/[\s·\-_/，,。：:]+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 2),
      ]),
    ].slice(0, 10);

    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'topic',
        subkind: 'topic',
        title: cleanTitle,
        subtitle: opts.summary?.trim().slice(0, 60) || '专项项目推进会话',
        avatar_text: '📂',
        pinned_rank: 50,
        attention_state: 'watching',
        last_message_preview: opts.summary?.trim().slice(0, 120) || `已拆为独立事项会话：${cleanTitle}`,
        last_message_sender: '主分身',
        last_activity_at: ts,
        metadata: {
          chat_ids: chatIds,
          ...(chatIds[0] ? { origin_chat_id: chatIds[0] } : {}),
          ...(opts.origin_session_key ? { origin_session_key: opts.origin_session_key } : {}),
          ...(opts.matter_id ? { matter_id: opts.matter_id } : {}),
          ...(opts.service_ids?.length ? { service_ids: opts.service_ids } : {}),
          keywords,
          summary: opts.summary ?? '',
        },
      },
      ts,
    );

    const entities: A2UIEntityChip[] = [];
    if (chatIds[0]) {
      const originChat = this.db.getSession(`lark:${chatIds[0]}`);
      entities.push({
        kind: 'feishu_context',
        label: `飞书·${originChat?.title || chatIds[0]}`,
        chat_id: chatIds[0],
      });
    }
    const seedCard: A2UICardBlock = {
      card_kind: 'insight',
      badge_label: '已建项目 Session',
      headline: `📂 专项会话已就绪：${cleanTitle}`,
      bullets: [
        ...(opts.summary ? [opts.summary] : []),
        ...(chatIds.length > 0
          ? [`已自动绑定关联飞书上下文（${chatIds.length} 个会话），后续相关进展将直接归流至此。`]
          : ['后续命中相关关键词、Meego/Codebase 动态或盯盘信号将自动归流至此。']),
      ],
      entities,
      actions: chatIds[0]
        ? [
            {
              id: `open_ctx_${sessionKey}`,
              label: '看飞书原现场',
              variant: 'secondary',
              icon: '👀',
              state: 'idle',
              command: { kind: 'open_feishu_context', payload: { chat_id: chatIds[0] } },
            },
          ]
        : [],
    };

    const { message: seedMsg } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `topic_seed_${ts}`,
      role: 'topic_twin',
      sender_name: '📂 事项分身',
      content: seedCard.headline,
      rich_meta: {
        ...(opts.matter_id ? { matter_id: opts.matter_id } : {}),
        ...(chatIds[0] ? { origin_chat_id: chatIds[0] } : {}),
        a2ui: seedCard,
      },
      created_at: ts,
    });

    this.bus.emit({ type: 'session.updated', session: sess });
    this.bus.emit({ type: 'message.created', session_key: sessionKey, message: seedMsg });
    return sess;
  }

  /**
   * Routes a newly discovered platform item (Meego / Codebase MR / BITS / Oncall / custom_cli)
   * into matching `LiveWatcher`s and the best active project `topic:*` / `codex:*` session (or `chief`).
   */
  async routeConnectorItemToSession(
    connector: PlatformConnector,
    item: ConnectorDiscoveredItem,
  ): Promise<{ routedSessionKey: string; message: SessionMessage }> {
    const ts = this.now();
    // 1. Check active LiveWatchers first
    const watcherSource: 'feishu' | 'meego' | 'codebase' | 'bits' =
      item.source_kind === 'meego' || item.source_kind === 'codebase' || item.source_kind === 'bits'
        ? item.source_kind
        : 'feishu';
    const watcherHits = this.autonomy
      ? this.autonomy.matchAndTriggerWatchers({
          source_kind: watcherSource,
          sender_name: item.author,
          text: `${item.title} ${item.summary}`,
          title: item.title,
          url: item.url,
        })
      : [];

    // Auto-track newly discovered Meego / Codebase / BITS items silently inside unified Tracking view (deduped by item ID)
    if (this.autonomy && watcherHits.length === 0 && (watcherSource === 'meego' || watcherSource === 'codebase' || watcherSource === 'bits')) {
      const safeId = item.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'item';
      const autoWatcherId = `w_conn_${connector.kind}_${safeId}`;
      const existingAuto = this.db.getLiveWatcher(autoWatcherId);
      if (!existingAuto || existingAuto.status !== 'cancelled') {
        this.autonomy.createWatcher(
          {
            id: autoWatcherId,
            title: `${item.source_kind === 'meego' ? 'Meego' : 'MR'} · ${item.title.slice(0, 32)}`,
            origin: 'agent_followup',
            source_kind: watcherSource,
            target_sender_name: item.author ?? item.repo ?? connector.name,
            match_keywords: [item.id, ...(item.repo ? [item.repo] : [])].filter(Boolean),
            condition_desc: item.summary || item.title,
            on_match_action: 'propose_reply',
            route_session_key: connector.route_session_key || 'chief',
            stage: 'needs_you',
            progress_note: `发现${connector.name}新动态：${(item.status || '待你查看').slice(0, 24)}`,
            created_at: ts,
          },
          { postCardToSession: false },
        );
      }
    }

    // 2. Pick target Agent Session (watcher route -> matched topic/codex -> connector route -> chief)
    const matchedAgent =
      watcherHits[0]?.watcher.route_session_key && watcherHits[0].watcher.route_session_key !== 'chief'
        ? this.db.getSession(watcherHits[0].watcher.route_session_key)
        : matchAgentSessionForSignal(this.db.listSessions({ agentOnly: true, limit: 100 }), {
            repo_or_service: item.repo,
            text: `${item.title} ${item.summary}`,
          });
    const preferredKey =
      matchedAgent?.session_key ??
      (connector.route_session_key && this.db.getSession(connector.route_session_key)
        ? connector.route_session_key
        : 'chief');

    const entities: A2UIEntityChip[] = [];
    if (item.source_kind === 'meego') {
      entities.push({ kind: 'meego', label: `Meego #${item.id}`, url: item.url });
    } else if (item.source_kind === 'codebase' || item.source_kind === 'bits') {
      entities.push({ kind: 'mr', label: `MR !${item.id}`, url: item.url });
    } else if (item.url) {
      entities.push({ kind: 'url', label: item.title.slice(0, 26), url: item.url });
    }

    const actions: A2UICardBlock['actions'] = [];
    if (item.url) {
      actions.push({
        id: `open_url_${item.id}`,
        label: '查看详情',
        variant: 'secondary',
        icon: '↗',
        state: 'idle',
        command: { kind: 'open_url', payload: { url: item.url } },
      });
    }
    actions.push({
      id: `analyze_${item.id}`,
      label: '让分身深入分析',
      variant: 'primary',
      icon: '⚡',
      state: 'idle',
      command: {
        kind: 'send_prompt',
        payload: {
          session_key: preferredKey,
          prompt: `请结合代码与上下文，帮我分析「${item.title}」（${item.summary}${item.url ? ` ${item.url}` : ''}）并给出处理建议。`,
        },
      },
    });
    if (preferredKey === 'chief') {
      actions.push({
        id: `spawn_topic_${item.id}`,
        label: '拆为独立项目 Session 深聊',
        variant: 'ghost',
        icon: '📂',
        state: 'idle',
        command: {
          kind: 'spawn_topic_session',
          payload: {
            title: item.title.slice(0, 36),
            summary: item.summary,
            service_ids: item.repo ? [item.repo] : [],
          },
        },
      });
    }

    const card: A2UICardBlock = {
      card_kind: 'insight',
      badge_label: connector.name,
      headline: `${item.source_kind === 'meego' ? '🎫' : item.source_kind === 'codebase' || item.source_kind === 'bits' ? '🔀' : '📡'} ${item.title}`,
      bullets: [item.summary].filter(Boolean),
      entities,
      actions,
    };

    const { message } = this.db.upsertSessionMessage({
      session_key: preferredKey,
      ext_id: `conn_${connector.id}_${item.id}_${ts}`,
      role: preferredKey === 'chief' ? 'chief_twin' : 'topic_twin',
      sender_name: `📡 ${connector.name}`,
      content: `${card.headline}\n${item.summary}`,
      rich_meta: {
        connector_id: connector.id,
        a2ui: card,
      },
      created_at: ts,
    });

    const prevSess = this.db.getSession(preferredKey);
    const updatedSess = this.db.upsertSession(
      {
        session_key: preferredKey,
        last_message_preview: card.headline.slice(0, 120),
        last_message_sender: connector.name,
        last_activity_at: ts,
        unread_count: (prevSess?.unread_count ?? 0) + 1,
      },
      ts,
    );
    this.bus.emit({ type: 'message.created', session_key: preferredKey, message });
    this.bus.emit({ type: 'session.updated', session: updatedSess });

    return { routedSessionKey: preferredKey, message };
  }

  /**
   * Proactive Watcher Hit Executor:
   * Actually executes the watcher's intent (`propose_reply`, `auto_reply`, `run_prompt`, or smart `notify`)
   * using real knowledge retrieval + recent context so hits arrive ALREADY investigated with a 1-click decision!
   */
  async handleWatcherTriggered(
    watcher: LiveWatcher,
    signal: WatcherTriggeredSignal,
  ): Promise<{ ok: boolean; matter?: Matter | null }> {
    if (!this.autonomy) return { ok: false };
    const ts = this.now();
    const targetKey = this.db.getSession(watcher.route_session_key)
      ? watcher.route_session_key
      : 'chief';
    const targetSess = this.db.getSession(targetKey);
    const chatId = signal.chat_id || watcher.target_chat_id || undefined;
    const chatSessionKey = chatId ? `lark:${chatId}` : targetKey;
    const chatSess =
      this.db.getSession(chatSessionKey) ??
      (chatId
        ? this.db.upsertSession(
            {
              session_key: chatSessionKey,
              kind: 'lark',
              subkind: 'p2p',
              title: signal.channel_title || watcher.target_sender_name || chatId,
              external_url: buildFeishuAppLink(chatId),
              last_activity_at: ts,
              metadata: { chat_id: chatId },
            },
            ts,
          )
        : targetSess);

    // 1. Pull relevant personal knowledge + authorized local code repos + recent Feishu context
    const queryText = `${watcher.title} ${watcher.condition_desc} ${signal.text} ${watcher.action_prompt ?? ''}`;
    const retrieved = this.knowledge
      ? this.knowledge.retrieveRelevantContext(queryText, {
          maxNodes: 3,
          maxChars: 1_500,
          recordCitations: true,
        })
      : null;
    const authorizedReposBlock = this.buildAuthorizedCodeReposBlock(
      `${signal.channel_title || ''} ${queryText}`,
    );

    const ringContext =
      chatId && this.funnel
        ? this.funnel
            .getLarkChannelContext(chatId, 8)
            .messages.map((m) => `[${m.is_self ? '我' : m.sender_name || '对方'}] ${m.content.slice(0, 140)}`)
            .join('\n')
        : '';

    this.autonomy.updateWatcher(watcher.id, {
      stage: 'investigating',
      progress_note: retrieved?.matchedSources.length
        ? `已命中 ${retrieved.matchedSources.length} 份关联记忆，分身正在同一会话上下文中查证并整理方案…`
        : '已获取上下文现场，分身正在同一会话上下文中查证并准备下一步建议…',
    });

    const instruction =
      watcher.on_match_action === 'run_prompt' && watcher.action_prompt?.trim()
        ? `请立刻执行用户预设指令：${watcher.action_prompt.trim()}`
        : watcher.on_match_action === 'auto_reply'
          ? '请基于证据判断回复内容，输出简洁自然的 <twin_action>{"kind":"propose_matter",...}</twin_action> 供自动自主准则评估。'
          : '请基于证据提炼核心结论（涉及代码/端上问题先用 rg 查本地代码仓源码），并给出一条可直接发出的简短自然回复草稿（使用 <twin_action>{"kind":"propose_matter",...}</twin_action>）。';

    const triageSystemPrompt = this.loadPromptFile(
      'session-triage.md',
      '你是个人数字分身，请基于证据给出结论和下一步回复建议。',
    );
    const existingOpenWatchMatter = this.db
      .listMatters({
        sessionKey: chatSessionKey,
        statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
        limit: 5,
      })
      .find((m) => m.kind === 'reply' || m.kind === 'send') ?? null;
    const watcherPayloadLines = [
      `## 命中的追踪事项`,
      `- 标题：${watcher.title}`,
      `- 追踪条件：${watcher.condition_desc}`,
      `- 动作模式：${watcher.on_match_action}`,
      ...(watcher.action_prompt ? [`- 预设指令：${watcher.action_prompt}`] : []),
      ...(existingOpenWatchMatter
        ? [
            '',
            `## 本会话已有未拍板的旧方案（${existingOpenWatchMatter.id}）— 请合并升级而非重复开新卡`,
            `- 旧标题：${existingOpenWatchMatter.title}`,
            `- 旧草稿：${existingOpenWatchMatter.draft_text.slice(0, 220)}`,
            '- 请结合刚收到的新进展，把旧方案与新结论融合成唯一一份完整草稿（系统将就地更新原卡）。',
          ]
        : []),
      '',
      '## 刚收到的新进展',
      `- 来源：${signal.channel_title || watcher.target_sender_name || signal.source_kind}`,
      `- 发送人：${signal.sender_name || '对方'}`,
      `- 内容：${signal.text}`,
      ...(ringContext ? ['', '## 原现场最近对话', ringContext] : []),
      ...(authorizedReposBlock ? ['', authorizedReposBlock] : []),
      ...(retrieved?.promptBlock ? ['', retrieved.promptBlock] : []),
      '',
      instruction,
    ];
    const freshPrompt = [triageSystemPrompt, '', ...watcherPayloadLines].join('\n');

    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-watch-${ts}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);

    let rawText = '';
    let turnId: string | null = null;
    try {
      const watchTurn = await this.withChatTurnLock(chatSessionKey, async () => {
        const threadState = chatSess
          ? this.resolveSessionThread(chatSess)
          : { threadId: null, isContinuation: false, turns: 0, lastTurnAt: 0 };
        const recentChatMsgs = this.db.listSessionMessages(chatSessionKey, 10);
        const continuationPrompt = [
          `## 续轮增量上下文（同一会话持续线程：${chatSess?.title || watcher.title} | ${chatSessionKey}）`,
          ...(recentChatMsgs.length > 0
            ? [
                '### 最近完整对话脉络',
                ...recentChatMsgs.map((m) => {
                  const isNew = threadState.lastTurnAt > 0 && m.created_at > threadState.lastTurnAt;
                  return `${isNew ? '[新] ' : ''}[${m.role} | ${m.sender_name || m.role}] ${m.content.slice(0, 260)}`;
                }),
              ]
            : []),
          '',
          ...watcherPayloadLines,
        ].join('\n');

        const res = await this.runSessionCodexTurn({
          sessionKey: chatSessionKey,
          sessionTitle: chatSess?.title || watcher.title,
          prompt: threadState.isContinuation ? continuationPrompt : freshPrompt,
          fallbackFreshPrompt: freshPrompt,
          developerInstructions: triageSystemPrompt,
          userText: `${watcher.title} ${signal.text}`.trim(),
          cwd: this.getWorkspaceDir(),
          sandboxMode: 'workspace-write',
          networkAccess: true,
          threadId: threadState.threadId,
          persistThread: true,
          taskKind: 'triage',
          env: guardedEnv,
        });
        if (res.threadId && !res.interrupted) {
          this.persistSessionThread(chatSessionKey, res.threadId, threadState.turns, {
            lastMessageAt: signal.message_created_at ?? ts,
          });
        }
        return res;
      });
      rawText = watchTurn.rawText;
      turnId = watchTurn.turnId;
    } catch {
      rawText = '';
    }

    const { cleanText, actions } = extractTwinActions(rawText || '');
    const knowledgeEvidence: MatterEvidence[] = (retrieved?.matchedSources ?? [])
      .slice(0, 2)
      .map((ks) => ({
        source_type:
          ks.source_kind === 'local_code' || ks.source_kind === 'github'
            ? 'git'
            : ks.source_kind === 'codebase_repo_or_mr'
              ? 'bytedcli'
              : 'lark_doc',
        title: `记忆·${ks.title}`,
        snippet: ks.summary,
        url: ks.origin_url ?? undefined,
      }));

    let resultingMatter: Matter | null = null;
    if (this.delegation) {
      const matterAct = actions.find(
        (a) => a.kind === 'propose_matter' || a.kind === 'propose_reply' || a.kind === 'propose_send',
      );
      const draftText =
        matterAct && matterAct.kind === 'propose_matter'
          ? matterAct.draft_text
          : matterAct && (matterAct.kind === 'propose_reply' || matterAct.kind === 'propose_send')
            ? matterAct.draft
            : watcher.on_match_action !== 'notify' && cleanText
              ? cleanText.slice(0, 220)
              : '';

      if (draftText.trim()) {
        const originSessionKey = chatId ? `lark:${chatId}` : targetKey;
        const originSess = this.db.getSession(originSessionKey);
        const category: MatterCategory =
          matterAct && matterAct.kind === 'propose_matter' && matterAct.category
            ? matterAct.category
            : 'fact';
        const confidence =
          matterAct && matterAct.kind === 'propose_matter' && typeof matterAct.confidence === 'number'
            ? matterAct.confidence
            : 0.85;
        const autoEval =
          watcher.on_match_action === 'auto_reply'
            ? this.autonomy.evaluateForMatter({
                originSession: originSess,
                originSessionKey,
                chatId,
                senderId: signal.sender_id ?? watcher.target_sender_id ?? undefined,
                senderName: signal.sender_name ?? watcher.target_sender_name ?? undefined,
                category,
                confidence,
                reversible: Boolean(chatId),
                draftText: draftText.trim(),
                evidence: knowledgeEvidence,
                hasEvidence: knowledgeEvidence.length > 0,
              })
            : null;

        const { matter } = await this.delegation.createOrUpdateMatter({
          id:
            existingOpenWatchMatter?.id ??
            `mtr_watch_${watcher.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)}`,
          origin_session_key: originSessionKey,
          origin_title: signal.channel_title || watcher.target_sender_name || watcher.title,
          kind: chatId ? 'send' : 'reply',
          category,
          priority: 'briefing',
          title:
            (matterAct && matterAct.kind === 'propose_matter' && matterAct.title) ||
            `${watcher.title} · 建议下一步`,
          judgment:
            (matterAct && matterAct.kind === 'propose_matter' && matterAct.judgment) ||
            cleanText.slice(0, 140) ||
            `已结合上下文完成查证：${signal.text.slice(0, 80)}`,
          confidence,
          draft_text: draftText.trim(),
          evidence: knowledgeEvidence,
          sender_id: signal.sender_id ?? watcher.target_sender_id ?? undefined,
          sender_name: signal.sender_name ?? watcher.target_sender_name ?? undefined,
          turn_id: turnId,
          force_approve: !(autoEval?.outcome === 'auto_handled'),
        });
        resultingMatter = matter;

        if (autoEval?.outcome === 'auto_handled' && resultingMatter.status === 'pending_approval') {
          const autoRes = await this.delegation.executeNaturalAutoMatter(
            resultingMatter.id,
            autoEval.reason,
          );
          if (autoRes) resultingMatter = autoRes;
        }
      }
    }

    const doneByAuto = resultingMatter?.status === 'sent';
    this.autonomy.updateWatcher(watcher.id, {
      stage: doneByAuto ? 'done' : 'needs_you',
      matter_id: resultingMatter?.id ?? null,
      progress_note: doneByAuto
        ? '已查证并按规则自动办完，随时可看原现场或撤回'
        : resultingMatter
          ? '已完成查证并备好回复方案，等你一键拍板'
          : cleanText
            ? `查证结论：${cleanText.slice(0, 72)}`
            : '收到新进展，等你查看并决定下一步',
    });

    if (cleanText || resultingMatter) {
      const card = resultingMatter
        ? doneByAuto
          ? buildReceiptA2UICard(resultingMatter, {
              originChatId: chatId,
              peerSnippet: signal.text,
            })
          : buildDecisionA2UICard(resultingMatter, {
              originChatId: chatId,
              peerSnippet: signal.text,
              routedSessionKey: targetKey,
            })
        : undefined;
      if (card && retrieved?.citations.length) {
        card.entities = [...(card.entities ?? []), ...retrieved.citations.slice(0, 2)];
      }
      const { message: resultMsg } = this.db.upsertSessionMessage({
        session_key: targetKey,
        ext_id: `watcher_inv_${watcher.id}_${ts}_${randomUUID().slice(0, 5)}`,
        role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
        sender_name: targetSess?.kind === 'topic' ? '📂 事项分身' : '🏠 主分身',
        content:
          cleanText ||
          (resultingMatter ? `${card?.headline ?? resultingMatter.title}` : `已完成「${watcher.title}」的查证`),
        rich_meta: {
          watcher_id: watcher.id,
          ...(resultingMatter ? { matter_id: resultingMatter.id } : {}),
          ...(chatId ? { origin_chat_id: chatId } : {}),
          ...(card ? { a2ui: card } : {}),
          ...(retrieved?.citations.length ? { entities: retrieved.citations } : {}),
        },
        created_at: this.now(),
      });
      this.bus.emit({ type: 'message.created', session_key: targetKey, message: resultMsg });
    }

    return { ok: true, matter: resultingMatter };
  }

  /**
   * Proactive Overdue Watcher Nudge Drafter:
   * Prepares a polite, natural Chinese follow-up nudge draft pushed to `pending_approval`
   * (`force_approve: true`) — NEVER auto-sends outbound nudges without user confirmation!
   */
  async handleWatcherExpired(watcher: LiveWatcher): Promise<{ ok: boolean; matter?: Matter | null }> {
    if (!this.autonomy || !this.delegation) return { ok: false };
    const chatId = watcher.target_chat_id || undefined;
    const targetName = watcher.target_sender_name || '这边';
    const topicShort = watcher.title.replace(/^盯[「"]?/, '').slice(0, 26);
    const defaultNudge = `辛苦同步下「${topicShort}」最新进展哈，方便的时候回我一声～`;

    const originSessionKey = chatId ? `lark:${chatId}` : watcher.route_session_key || 'chief';
    const { matter } = await this.delegation.createOrUpdateMatter({
      origin_session_key: originSessionKey,
      origin_title: targetName,
      kind: chatId ? 'send' : 'reply',
      category: 'stance',
      priority: 'briefing',
      title: `超期未回 · 催办「${topicShort}」`,
      judgment: `距离预期跟进时限已超时且暂未收到对方回复，已为你拟好温和催办语，确认后一键发出（绝不擅自催人）。`,
      confidence: 0.72,
      draft_text: defaultNudge,
      evidence: [],
      sender_id: watcher.target_sender_id ?? undefined,
      sender_name: watcher.target_sender_name ?? undefined,
      force_approve: true,
    });

    this.autonomy.updateWatcher(watcher.id, {
      stage: 'needs_you',
      matter_id: matter.id,
      progress_note: '已超期未回复，已拟好温和催办语，等你一键发出',
    });

    return { ok: true, matter };
  }

  /**
   * Generates a narrative `🏠 Mec` Chief Briefing with live transcluded `matter_ids`
   * and automatic `seen_in_origin_at` awareness.
   */
  generateChiefBriefing(
    trigger: 'return_from_idle' | 'meeting_ended' | 'routine' | 'manual',
    opts: { awayMinutes?: number; extraNote?: string } = {},
  ): SessionMessage {
    const ts = this.now();
    const allMatters = this.db.listMatters({ limit: 100 });
    const needsYou = allMatters.filter(
      (m) => m.status === 'pending_approval' || m.status === 'intercepted',
    );
    const delayed = allMatters.filter((m) => m.status === 'delayed_countdown');
    const investigating = allMatters.filter(
      (m) => m.status === 'investigating' || m.status === 'executing',
    );
    const recentAutoHandled = allMatters.filter(
      (m) => m.status === 'sent' && ts - m.updated_at <= 12 * 3_600_000,
    );

    const unseenNeedsCount = needsYou.filter((m) => m.seen_in_origin_at === null).length;
    const seenNeedsCount = needsYou.length - unseenNeedsCount;

    const triggerHeadline =
      trigger === 'return_from_idle'
        ? `你离开约 ${opts.awayMinutes ?? 15} 分钟期间的跨会话简报`
        : trigger === 'meeting_ended'
          ? '散会收口简报'
          : trigger === 'routine'
            ? '例行巡检简报'
            : 'Mec 即时全局简报';

    const lines: string[] = [`**${triggerHeadline}**`];
    const statsParts: string[] = [];
    if (needsYou.length > 0) {
      statsParts.push(
        `🔴 **${needsYou.length} 件等你拍板**${seenNeedsCount > 0 ? `（其中 ${seenNeedsCount} 件已在原会话看过，可自动折叠）` : ''}`,
      );
    }
    if (delayed.length > 0) {
      statsParts.push(`⏱ **${delayed.length} 件正在延时代发倒计时**`);
    }
    if (recentAutoHandled.length > 0) {
      statsParts.push(`🟢 **${recentAutoHandled.length} 件已替你全权处理**`);
    }
    if (investigating.length > 0) {
      statsParts.push(`🔵 **${investigating.length} 件正在后台调查中**`);
    }

    if (statsParts.length > 0) {
      lines.push(statsParts.join(' · '));
    } else {
      lines.push('当前全部会话清零，无待你拍板事项，一切平稳推进。');
    }

    const redlineHits = needsYou.filter((m) => m.redline_reasons.length > 0);
    if (redlineHits.length > 0) {
      lines.push(
        `⚠️ **红线重点拍板（${redlineHits.length} 件）**：${redlineHits
          .slice(0, 3)
          .map((m) => `「${m.origin_title}」${m.title}（${m.redline_reasons[0]}）`)
          .join('；')}`,
      );
    } else if (needsYou.length > 0) {
      lines.push(
        `📌 **核心待定**：${needsYou
          .slice(0, 3)
          .map((m) => `「${m.origin_title}」${m.judgment.slice(0, 48)}`)
          .join('；')}`,
      );
    }

    if (recentAutoHandled.length > 0) {
      lines.push(
        `✅ **已自动代办**：${recentAutoHandled
          .slice(0, 3)
          .map((m) => `「${m.origin_title}」${m.title}`)
          .join('；')}`,
      );
    }

    // Load chief-briefing.md prompt rule anchor (for consistent executive style & future LLM expansion)
    const briefingGuidelines = this.loadPromptFile('chief-briefing.md', '');
    if (opts.extraNote?.trim()) {
      lines.push(opts.extraNote.trim());
    } else if (briefingGuidelines && needsYou.length === 0 && delayed.length === 0 && recentAutoHandled.length === 0) {
      lines.push('各渠道均在静默巡检中，无需你介入。');
    }

    const pulseSnap = this.pulse?.getLatestSnapshot();
    if (pulseSnap && pulseSnap.updated_at > 0 && pulseSnap.todayNarrative) {
      lines.push(`⌨️ 研发脉搏：${pulseSnap.todayNarrative}`);
    }

    const matterIds = [
      ...needsYou.map((m) => m.id),
      ...delayed.map((m) => m.id),
      ...investigating.map((m) => m.id),
      ...recentAutoHandled.slice(0, 8).map((m) => m.id),
    ];

    this.db.markMattersSeenInChief(matterIds, ts);

    const { message } = this.db.upsertSessionMessage({
      session_key: 'chief',
      ext_id: `briefing_${trigger}_${ts}_${randomUUID().slice(0, 5)}`,
      role: 'chief_briefing',
      sender_name: '🏠 Mec',
      content: lines.join('\n'),
      rich_meta: {
        matter_ids: matterIds,
        briefing_trigger: trigger,
        ...(opts.awayMinutes !== undefined ? { away_minutes: opts.awayMinutes } : {}),
      },
      created_at: ts,
    });

    const updatedChief = this.db.upsertSession(
      {
        session_key: 'chief',
        last_message_preview: lines.slice(0, 2).join(' · ').replace(/\*\*/g, '').slice(0, 120),
        last_message_sender: 'Mec',
        last_activity_at: ts,
      },
      ts,
    );

    this.bus.emit({ type: 'message.created', session_key: 'chief', message });
    this.bus.emit({ type: 'session.updated', session: updatedChief });
    return message;
  }

  /**
   * Opens or creates a unified session (`POST /api/sessions/open`):
   * - `lark`: opens existing or searched Feishu chat session
   * - `codex`: opens existing local thread OR creates an isolated Git Worktree coding session
   * - `meeting`: creates a manual live Meeting Room session
   */
  async openOrCreateSession(req: {
    kind: 'lark' | 'topic' | 'codex' | 'meeting';
    query?: string;
    chat_id?: string;
    repo_path?: string;
    prompt?: string;
    create_worktree?: boolean;
    title?: string;
    summary?: string;
    keywords?: string[];
    service_ids?: string[];
  }): Promise<{ ok: boolean; session: SessionSummary | null; error?: string }> {
    const ts = this.now();

    if (req.kind === 'topic') {
      const sess = this.spawnTopicSession({
        title: req.title?.trim() || req.query?.trim() || '新项目议题',
        summary: req.summary,
        chat_id: req.chat_id,
        keywords: req.keywords,
        service_ids: req.service_ids,
      });
      if (req.prompt?.trim()) {
        await this.handleSessionMessage(sess.session_key, {
          mode: 'whisper',
          text: req.prompt.trim(),
        });
      }
      return { ok: true, session: this.db.getSession(sess.session_key) ?? sess };
    }

    if (req.kind === 'lark') {
      let chatId = req.chat_id?.trim() || '';
      let chatName = req.title?.trim() || req.query?.trim() || '';
      if (!chatId && req.query?.trim()) {
        // Check local sessions first
        const qLow = req.query.trim().toLowerCase();
        const localHit = this.db
          .listSessions({ filter: 'lark', limit: 200 })
          .find(
            (s) =>
              s.title.toLowerCase().includes(qLow) ||
              s.session_key.toLowerCase().includes(qLow),
          );
        if (localHit) {
          return { ok: true, session: localHit };
        }
        const candidates = await this.resolveChatsByName(req.query.trim());
        if (candidates[0]) {
          chatId = candidates[0].chat_id;
          chatName = candidates[0].name;
        }
      }
      if (!chatId) {
        return { ok: false, session: null, error: '未找到匹配的飞书会话，请确认群名或联系人姓名' };
      }
      const sess = this.db.upsertSession(
        {
          session_key: `lark:${chatId}`,
          kind: 'lark',
          subkind: chatId.startsWith('ou_') ? 'p2p' : 'group',
          title: chatName || chatId,
          external_url: buildFeishuAppLink(chatId),
          last_activity_at: ts,
          metadata: { chat_id: chatId },
        },
        ts,
      );
      this.bus.emit({ type: 'session.updated', session: sess });
      return { ok: true, session: sess };
    }

    if (req.kind === 'meeting') {
      const meetingId = `mtg_manual_${ts}`;
      const sessionKey = `meeting:${meetingId}`;
      const title = req.title?.trim() || req.query?.trim() || '即时会议室';
      const sess = this.db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'meeting',
          subkind: 'live',
          title: title.startsWith('🎙️') ? title : `🎙️ ${title}`,
          subtitle: '手动开启会议室',
          avatar_text: '🎙️',
          pinned_rank: 200,
          attention_state: 'investigating',
          last_activity_at: ts,
          metadata: { meeting_id: meetingId, meeting_paused: false },
        },
        ts,
      );
      this.bus.emit({ type: 'session.updated', session: sess });
      return { ok: true, session: sess };
    }

    // kind === 'codex'
    let repoPath = req.repo_path?.trim() || '';
    if (!repoPath && req.query?.trim()) {
      const resolved = this.resolveTargetService(req.query.trim());
      if (resolved.exact) {
        repoPath = resolved.exact.repo;
      }
    }
    if (!repoPath) {
      const services = this.callbacks.listServices?.() ?? this.memory.getDiscoveredRepos();
      repoPath = services[0]?.repo || this.getWorkspaceDir();
    }

    const slug = `${(req.title || req.query || 'task').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 20) || 'task'}-${ts.toString(36)}`;
    let sessionCwd = repoPath;
    let branchName: string | undefined;
    let baseBranchUsed: string | undefined;
    let subkind: 'local_codex' | 'twin_worktree' = 'local_codex';
    let sandboxMode: 'read-only' | 'workspace-write' = 'workspace-write';
    let worktreeFailureReason: string | undefined;

    if (req.create_worktree && this.worktree && existsSync(join(repoPath, '.git'))) {
      const wtPath = join(this.worktreeRoot, slug);
      branchName = `ghost/${slug}`;
      baseBranchUsed = await this.detectDefaultBaseBranch(repoPath);
      try {
        await this.worktree.create(repoPath, wtPath, baseBranchUsed, branchName);
        sessionCwd = wtPath;
        subkind = 'twin_worktree';
      } catch (err) {
        // NEVER silently fall back to `workspace-write` on the user's main repo directory!
        // Switch to read-only analysis and surface the exact worktree error cleanly.
        sessionCwd = repoPath;
        branchName = undefined;
        subkind = 'local_codex';
        sandboxMode = 'read-only';
        worktreeFailureReason = err instanceof Error ? err.message : String(err);
      }
    }

    const sessionKey = `codex:${subkind === 'twin_worktree' ? `wt_${slug}` : `local_${slug}`}`;
    const title =
      req.title?.trim() ||
      (req.prompt ? req.prompt.trim().slice(0, 36) : `Codex · ${basename(repoPath)}`);
    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'codex',
        subkind,
        title,
        subtitle: worktreeFailureReason
          ? `⚠️ 只读保护（Worktree 创建失败，未改动主仓）`
          : [basename(repoPath), branchName].filter(Boolean).join(' · '),
        avatar_text: '⌨️',
        attention_state: req.prompt ? 'investigating' : 'watching',
        last_message_preview: worktreeFailureReason
          ? `⚠️ Worktree 创建失败（${worktreeFailureReason.slice(0, 60)}），已切换只读模式保护主仓`
          : req.prompt
            ? req.prompt.slice(0, 100)
            : `已就绪（${sessionCwd}）`,
        last_message_sender: 'Codex',
        last_activity_at: ts,
        metadata: {
          cwd: sessionCwd,
          repo_path: repoPath,
          sandbox_mode: sandboxMode,
          ...(branchName ? { branch: branchName } : {}),
          ...(baseBranchUsed ? { base_branch: baseBranchUsed } : {}),
          ...(worktreeFailureReason ? { worktree_failed_reason: worktreeFailureReason } : {}),
        },
      },
      ts,
    );
    this.bus.emit({ type: 'session.updated', session: sess });

    if (worktreeFailureReason) {
      const { message: warnMsg } = this.db.upsertSessionMessage({
        session_key: sessionKey,
        ext_id: `wt_warn_${ts}`,
        role: 'codex_twin',
        sender_name: '⌨️ Codex 安全守卫',
        content: `⚠️ 隔离 Git Worktree 创建失败（原因：${worktreeFailureReason}）。为保护你的主工作区，本会话已自动锁定为 **只读分析模式（read-only）**，不会改动主仓任何文件。`,
        rich_meta: {},
        created_at: ts,
      });
      this.bus.emit({ type: 'message.created', session_key: sessionKey, message: warnMsg });
    }

    if (req.prompt?.trim()) {
      await this.handleSessionMessage(sessionKey, {
        mode: 'whisper',
        text: req.prompt.trim(),
        effort: 'high',
      });
    }

    return { ok: true, session: this.db.getSession(sessionKey) ?? sess };
  }

  /**
   * Answers mid-meeting live Q&A (`Q10`) against live transcript + context.md + local repos/docs.
   */
  async answerMidMeetingQuestion(ctx: {
    meetingId: string;
    sessionKey: string;
    question: string;
    recentTranscripts: TranscriptEntry[];
    contextPath?: string;
  }): Promise<{ answer: string; talkingPoints?: string[]; sourceQuote?: string }> {
    let contextMd = '';
    if (ctx.contextPath && existsSync(ctx.contextPath)) {
      try {
        contextMd = readFileSync(ctx.contextPath, 'utf8').slice(0, 4_000);
      } catch {
        // ignore
      }
    }
    const transcriptSnippet = ctx.recentTranscripts
      .slice(-15)
      .map((t) => `[${t.track === 'me' ? '我' : (t.speaker || '对方')}] ${t.text}`)
      .join('\n');

    const prompt = [
      '你是正在开会中的 SupaMec 实时会议参谋。请直接、极简地回答用户的会中提问（先给 1 句核心结论 <= 80 字，随后可给 2-3 条可直接说出口的要点）。',
      '可调用只读 lark-cli / bytedcli / git 核实代码或文档事实。',
      '',
      '## 会议背景 context.md',
      contextMd || '(无)',
      '',
      '## 最近会议逐字稿',
      transcriptSnippet || '(暂无)',
      '',
      '## 用户会中提问',
      ctx.question,
    ].join('\n');

    const appServerOffset = this.appServer?.snapshotSentinelOffset() ?? 0;
    const proposalPath = join(
      this.stateDir,
      'ctx',
      `sentinel-mtg-${this.now()}-${randomUUID().slice(0, 6)}.jsonl`,
    );
    const guardedEnv = this.shim.buildGuardedEnv(proposalPath);

    let rawText = '';
    if (this.appServer) {
      const res = await this.appServer.runTurn({
        sessionKey: ctx.sessionKey,
        sessionTitle: `🎙️ ${ctx.meetingId}`,
        prompt,
        userText: ctx.question,
        cwd: this.getWorkspaceDir(),
        taskKind: 'meeting',
        effort: 'high',
        env: guardedEnv,
      });
      rawText = res.rawText;
    } else {
      const res = await this.codex.exec({
        cwd: this.getWorkspaceDir(),
        sandbox: 'workspace-write',
        networkAccess: true,
        prompt,
        skipGitRepoCheck: true,
        disableRetry: true,
        env: guardedEnv,
      });
      rawText = res.rawText;
    }
    this.consumeInterceptedProposals(proposalPath);
    this.appServer?.readSentinelProposalsSince(appServerOffset);

    const lines = (rawText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const answer = lines[0] || `已核查「${ctx.question}」，暂未发现冲突信息。`;
    const talkingPoints = lines
      .slice(1)
      .filter((l) => /^[-*•\d.]/.test(l))
      .map((l) => l.replace(/^[-*•\d.\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, 3);

    return {
      answer,
      ...(talkingPoints.length > 0 ? { talkingPoints } : {}),
    };
  }

  /**
   * P1-6: Records every learned rule/memory/routine/binding directly into Sent Ledger (reversible)
   * and emits `memory.updated` SSE WITHOUT creating noisy FYI digest cards!
   */
  private recordMemoryTraceAndUndo(
    file: MemoryFileName,
    previousContent: string,
    summary: string,
    via: DecisionVia = 'web',
    extraUndo?: UndoDescriptor[],
  ): TwinMemoryUndoEntry {
    const ts = this.now();
    this.bus.emit({ type: 'memory.updated', file, summary, updated_at: ts });
    const ledger = this.executor.recordMemoryUpdateLedger({
      file,
      previousContent,
      summary,
      via,
      extraUndo,
    });
    return {
      file,
      summary,
      ledger_id: ledger.id,
    };
  }
}
