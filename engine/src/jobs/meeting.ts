import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import type { DelegationEngine } from '../delegation.js';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexRunnerPort,
  CommandRunner,
  ExecutionOp,
  MeetingRecord,
  NotifierPort,
  ServiceConfig,
  SessionMessage,
  SessionSummary,
  TranscriptEntry,
  TriggersConfig,
  WhisperEntry,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import { resolveNativeSpyMacBin } from '../voice/asr-pipeline.js';
import { isWatchNudgeWhisper } from '../notify.js';
import type { CalendarMeetingEvent } from '../sensors/clock.js';
import { normalizeTodoDue, resolveLarkAssignee } from './reply.js';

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

export const CONTEXT_MAX_TOKENS = 3000;

export interface MeetingActionItem {
  task: string;
  owner: string;
  ddl: string;
  missing_owner: boolean;
}

export interface MeetingDigestOutput {
  title: string;
  summary: string;
  decisions: string[];
  action_items: MeetingActionItem[];
  open_questions: string[];
  group_message_draft: string;
}

export interface EarLaunchConfig {
  apps: string[];
  my_names: string[];
  grill: TriggersConfig['meeting']['grill'];
  grill_reasoning_effort: string;
  codex: {
    grill_reasoning_effort: string;
    model?: string;
  };
}

export interface EarSpawnArgs {
  meetingId: string;
  meetingDir: string;
  contextPath: string;
  engineUrl: string;
  startedAt: number;
  configPath: string;
  promptPath: string;
  config: EarLaunchConfig;
  cliArgs: string[];
  onExit?: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void;
}

export interface EarProcessHandle {
  pid?: number;
  kill(signal?: NodeJS.Signals): void;
  waitForExit?: Promise<void>;
}

export interface StopEarResult {
  stopped: boolean;
  partialCapture: boolean;
  timedOut: boolean;
  reason?: string;
}

export interface MeetingCardUpsertInput {
  thread_key: string;
  job_id?: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links?: Record<string, string>;
  codex_thread?: string | null;
  detail?: CardDetail;
}

export interface MeetingJobPorts {
  upsertCard(input: MeetingCardUpsertInput): Card;
  getCard?(threadKey: string): Card | null;
  upsertMeeting?(meeting: MeetingRecord): void;
  getMeeting?(meetingId: string): MeetingRecord | null;
  findMeetingByAlias?(anyId: string): MeetingRecord | null;
  recordWhisper?(whisper: WhisperEntry): void;
  getTranscripts?(meetingId: string): TranscriptEntry[];
  getBookmarkedWhispers?(meetingId: string): WhisperEntry[];
  matchServicesByKeywords?(text: string): ServiceConfig[];
  fetchPriorActionItems?(meetingTitle: string): Promise<string[]>;
  fetchRelatedDocs?(docUrls: string[]): Promise<string[]>;
  fetchRelatedMeego?(meetingTitle: string): Promise<string[]>;
  fetchOfficialMinutes?(minutesToken: string): Promise<string | null>;
  spawnEar?(args: EarSpawnArgs): EarProcessHandle | null;
  onEarExited?(meetingId: string, code: number | null, signal: NodeJS.Signals | null, error?: Error): void;
}

export interface MeetingJobOptions {
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  notifier: NotifierPort;
  ports: MeetingJobPorts;
  cmd?: CommandRunner;
  meetingsDir?: string;
  earScriptPath?: string;
  engineUrl?: string;
  promptsDir?: string;
  schemasDir?: string;
  now?: () => number;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.8 + other / 3.5);
}

export function truncateToTokenBudget(text: string, maxTokens = CONTEXT_MAX_TOKENS): string {
  if (estimateTokens(text) <= maxTokens) return text;

  const lines = text.split('\n');
  const kept: string[] = [];
  let running = '';

  for (const line of lines) {
    const candidate = running ? `${running}\n${line}` : line;
    if (estimateTokens(candidate) <= maxTokens - 12) {
      kept.push(line);
      running = candidate;
    } else {
      const remainingTokens = maxTokens - 12 - estimateTokens(running);
      if (remainingTokens > 10) {
        let lo = 0;
        let hi = line.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (estimateTokens(line.slice(0, mid)) <= remainingTokens) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        if (lo > 0) kept.push(line.slice(0, lo));
      }
      break;
    }
  }

  return `${kept.join('\n')}\n...(truncated to <=${maxTokens} tokens)`;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function validFeishuChatId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  return /^oc_[A-Za-z0-9_-]+$/.test(t) ? t : undefined;
}

/**
 * P1-13 / R3-28: Validates that extracted transcript/notes text contains substantive meeting content
 * rather than bare metadata JSON, lone titles, or short CLI diagnostic lines.
 */
function isSubstantiveMinutesText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 15) return false;
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      // Raw JSON payloads (metadata envelopes, CLI status dumps) are NEVER prose minutes text
      return false;
    } catch {
      // not valid JSON
    }
  }
  if (/^(?:error|warn(?:ing)?|info|debug|usage|status|ok|failed|not\s+found|no\s+notes)[:：\s]/i.test(trimmed)) {
    return false;
  }
  return true;
}

export class MeetingJobRunner {
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly notifier: NotifierPort;
  private readonly ports: MeetingJobPorts;
  private readonly cmd?: CommandRunner;
  private readonly meetingsDir: string;
  private readonly earScriptPath: string;
  private readonly engineUrl: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly now: () => number;

  private readonly earProcesses = new Map<string, EarProcessHandle>();
  private readonly intentionalStops = new Set<string>();
  private readonly digestLocks = new Map<string, Promise<void>>();
  private readonly meetingMeta = new Map<string, CalendarMeetingEvent>();
  private readonly externalIdMap = new Map<string, string>();
  private readonly finalizedDigests = new Map<
    string,
    { card: Card; digest: MeetingDigestOutput; reconciled: boolean; partialCapture?: boolean }
  >();
  private readonly partialCaptureMeetings = new Set<string>();

  constructor(opts: MeetingJobOptions) {
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.notifier = opts.notifier;
    this.ports = opts.ports;
    this.cmd = opts.cmd;
    this.meetingsDir = expandHomePath(opts.meetingsDir ?? '~/.aiu-spy/meetings');
    this.earScriptPath = opts.earScriptPath ?? join(ENGINE_ROOT, '..', 'ear', 'ear.py');
    this.engineUrl = opts.engineUrl ?? `http://${opts.triggers.server.bind}`;
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * P1-13: Resolves external IDs (`cal_event_id`, `vc_meeting_id`, `minute_token`) through BOTH
   * in-memory cache AND persisted DB `findMeetingByAlias` so alias lookups survive restarts!
   */
  resolveCanonicalMeetingId(externalOrCanonicalId: string): string {
    const cached = this.externalIdMap.get(externalOrCanonicalId);
    if (cached) return cached;

    const fromDb =
      this.ports.findMeetingByAlias?.(externalOrCanonicalId) ??
      this.ports.getMeeting?.(externalOrCanonicalId) ??
      null;
    if (fromDb) {
      this.externalIdMap.set(fromDb.id, fromDb.id);
      this.externalIdMap.set(externalOrCanonicalId, fromDb.id);
      if (fromDb.vc_meeting_id) this.externalIdMap.set(fromDb.vc_meeting_id, fromDb.id);
      if (fromDb.minute_token) this.externalIdMap.set(fromDb.minute_token, fromDb.id);
      return fromDb.id;
    }
    return externalOrCanonicalId;
  }

  linkMeetingIds(
    meetingId: string,
    links: {
      calEventId?: string;
      vcMeetingId?: string;
      minuteToken?: string;
      chatId?: string;
    },
  ): string {
    const candidates = [
      meetingId,
      links.vcMeetingId,
      links.calEventId,
      links.minuteToken,
    ].filter((x): x is string => Boolean(x && x.trim()));

    let canonical = meetingId;
    for (const c of candidates) {
      const mem = this.externalIdMap.get(c);
      if (mem) {
        canonical = mem;
        break;
      }
      const dbRec = this.ports.findMeetingByAlias?.(c) ?? this.ports.getMeeting?.(c);
      if (dbRec) {
        canonical = dbRec.id;
        break;
      }
    }

    this.externalIdMap.set(canonical, canonical);
    for (const c of candidates) {
      this.externalIdMap.set(c, canonical);
    }

    const existing = this.ports.getMeeting?.(canonical) ?? this.ports.findMeetingByAlias?.(canonical);
    const resolvedChat = validFeishuChatId(links.chatId) ?? validFeishuChatId(existing?.chat_id);
    if (existing) {
      this.ports.upsertMeeting?.({
        ...existing,
        cal_event: existing.cal_event ?? links.calEventId ?? null,
        vc_meeting_id: links.vcMeetingId ?? existing.vc_meeting_id ?? null,
        minute_token: links.minuteToken ?? existing.minute_token ?? null,
        chat_id: resolvedChat ?? null,
      });
    }
    return canonical;
  }

  async preloadMeeting(
    meeting: CalendarMeetingEvent,
    opts: { startEarNow?: boolean } = {},
  ): Promise<{
    meetingDir: string;
    contextPath: string;
    contextTokens: number;
    card: Card;
    earStarted: boolean;
  }> {
    this.meetingMeta.set(meeting.id, meeting);
    const validChat = validFeishuChatId(meeting.chat_id);
    this.externalIdMap.set(meeting.id, meeting.id);
    if (meeting.cal_event_id) this.externalIdMap.set(meeting.cal_event_id, meeting.id);
    if (meeting.vc_meeting_id) this.externalIdMap.set(meeting.vc_meeting_id, meeting.id);

    const meetingDir = join(this.meetingsDir, meeting.id.replace(/[^a-zA-Z0-9_-]/g, '_'));
    mkdirSync(meetingDir, { recursive: true });

    const [priorItems, docs, meegoItems] = await Promise.all([
      this.ports.fetchPriorActionItems?.(meeting.title) ?? Promise.resolve([]),
      this.ports.fetchRelatedDocs?.(meeting.doc_urls ?? []) ?? Promise.resolve([]),
      this.ports.fetchRelatedMeego?.(meeting.title) ?? Promise.resolve([]),
    ]);

    const matchedRepos =
      this.ports.matchServicesByKeywords?.(`${meeting.title} ${meeting.description ?? ''}`) ?? [];

    const sections: string[] = [
      `# Meeting Context: ${meeting.title}`,
      `- Meeting ID: ${meeting.id}`,
      `- Start: ${new Date(meeting.start_time).toISOString()}`,
      meeting.attendees && meeting.attendees.length > 0
        ? `- Attendees: ${meeting.attendees.join(', ')}`
        : '',
      '',
      '## Agenda / Description',
      meeting.description?.trim() || '(无日程简介)',
      '',
      '## Prior Action Items',
      priorItems.length > 0 ? priorItems.map((i) => `- ${i}`).join('\n') : '(无上次同名会议待办)',
      '',
      '## Related Meego',
      meegoItems.length > 0 ? meegoItems.map((m) => `- ${m}`).join('\n') : '(无关联 Meego)',
      '',
      '## Attached Docs Excerpts',
      docs.length > 0 ? docs.join('\n\n') : '(无附件文档)',
      '',
      '## Matched Codebase Facts',
      matchedRepos.length > 0
        ? matchedRepos
            .map((r) => `- ${r.id} (${r.repo}): keywords=${(r.match.keywords ?? []).join(',')}`)
            .join('\n')
        : '(无匹配代码服务)',
    ].filter((s) => s !== undefined);

    const rawContext = sections.join('\n');
    const boundedContext = truncateToTokenBudget(rawContext, CONTEXT_MAX_TOKENS);
    const contextTokens = estimateTokens(boundedContext);

    const contextPath = join(meetingDir, 'context.md');
    writeFileSync(contextPath, boundedContext, 'utf8');

    this.ports.upsertMeeting?.({
      id: meeting.id,
      cal_event: meeting.title,
      started_at: meeting.start_time,
      ended_at: null,
      dir: meetingDir,
      whispers: 0,
      chat_id: validChat ?? null,
      vc_meeting_id: meeting.vc_meeting_id ?? null,
      minute_token: null,
      active_at: null,
    });

    let earStarted = false;
    if (opts.startEarNow) {
      earStarted = this.startEarCapture(meeting.id, {
        startedAt: meeting.start_time,
        meetingDir,
        contextPath,
      }).started;
    }

    const card = this.ports.upsertCard({
      thread_key: `meeting:${meeting.id}:preload`,
      type: 'report',
      channel: 'digest',
      lines: [
        `【会前预载·${truncate(meeting.title, 16)}】上下文包已就绪（${contextTokens} tokens）`,
        `已做：汇总日程、文档(${docs.length})、Meego(${meegoItems.length})、上次待办(${priorItems.length})`,
        earStarted
          ? '监听：spy-ear 双轨私密听会已启动（HUD 对共享屏幕不可见）'
          : '监听：已就绪，开会进入会议 App 后自动启动 spy-ear 采集',
        '因为：会前 10 分钟预载（可直接忽略）',
      ],
      buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
      detail: {
        scenario: 's4_meeting',
        meeting_id: meeting.id,
        meeting_cal_event_id: meeting.cal_event_id ?? meeting.id,
        meeting_vc_id: meeting.vc_meeting_id,
        meeting_chat_id: validChat,
        chat_id: validChat,
      },
    });

    return { meetingDir, contextPath, contextTokens, card, earStarted };
  }

  /**
   * P1-14 & P1-15: Starts `spy-ear` with `--started-at`, `--config-json` (including
   * `codex.grill_reasoning_effort` & `grill_reasoning_effort`), and `--prompt-file`.
   */
  startEarCapture(
    meetingId: string,
    opts: { startedAt?: number; meetingDir?: string; contextPath?: string } = {},
  ): { started: boolean; configPath: string; promptPath: string; cliArgs: string[] } {
    const canonicalId = this.resolveCanonicalMeetingId(meetingId);
    const existingRec =
      this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
    const meetingDir =
      opts.meetingDir ??
      existingRec?.dir ??
      join(this.meetingsDir, canonicalId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    mkdirSync(meetingDir, { recursive: true });

    const contextPath = opts.contextPath ?? join(meetingDir, 'context.md');
    const startedAt = opts.startedAt ?? this.now();
    const effort = this.triggers.codex?.grill_reasoning_effort ?? 'low';
    const config: EarLaunchConfig = {
      apps: [...this.triggers.meeting.apps],
      my_names: [...(this.triggers.meeting.my_names ?? [])],
      grill: { ...this.triggers.meeting.grill },
      grill_reasoning_effort: effort,
      codex: {
        grill_reasoning_effort: effort,
        ...(this.triggers.codex?.model ? { model: this.triggers.codex.model } : {}),
      },
    };

    const configPath = join(meetingDir, 'ear-config.json');
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');

    const promptPath = join(this.promptsDir, 'grill-meeting.md');
    const cliArgs = [
      this.earScriptPath,
      '--meeting-id',
      canonicalId,
      '--meeting-dir',
      meetingDir,
      '--context',
      contextPath,
      '--engine-url',
      this.engineUrl,
      '--started-at',
      String(startedAt),
      '--config-json',
      configPath,
      '--prompt-file',
      promptPath,
    ];

    if (this.earProcesses.has(canonicalId)) {
      return { started: true, configPath, promptPath, cliArgs };
    }

    let exitNotified = false;
    let recordedExitCode: number | null | undefined = undefined;
    let recordedExitSignal: NodeJS.Signals | null | undefined = undefined;
    let recordedExitError: Error | undefined = undefined;
    const handleChildExit = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (exitNotified) return;
      exitNotified = true;
      recordedExitCode = code;
      recordedExitSignal = signal;
      recordedExitError = error;
      const wasIntentional = this.intentionalStops.has(canonicalId);
      const recBefore =
        this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
      const meetingAlreadyEnded =
        recBefore !== null && recBefore.ended_at !== null && recBefore.ended_at !== undefined;
      // R38 P1-12: `stopEar()` ONLY ever sends `SIGTERM` (`143`), NEVER `SIGINT` (`130`)!
      // An external `SIGINT` arriving before `stopEar()` exits `130` and MUST mark `partialCapture = true`.
      const isCleanIntentionalSignalExit =
        wasIntentional &&
        ((code === null && signal === 'SIGTERM') ||
          (signal === null && (code === 0 || code === 143)));
      const isCleanSilenceAutoEndExit =
        !wasIntentional && signal === null && code === 0 && meetingAlreadyEnded;
      // R32 P1-8, R35 P1-6, R36 P1-8 & R37 P1-6:
      // Every child exit is `partialCapture` UNLESS it was either:
      // 1) an intentional `stopEar()` clean drain (`0`, `143`/`130`, or `SIGTERM`/`SIGINT`), OR
      // 2) a natural `0` exit AFTER `/api/ear/status { ended: true }` already marked `ended_at`!
      const abnormalExit =
        Boolean(error) || (!isCleanIntentionalSignalExit && !isCleanSilenceAutoEndExit);
      if (abnormalExit) {
        this.partialCaptureMeetings.add(canonicalId);
        const rec = recBefore ?? this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
        if (rec) {
          this.ports.upsertMeeting?.({ ...rec, partial_capture: true });
        }
      }
      this.earProcesses.delete(canonicalId);
      this.intentionalStops.delete(canonicalId);
      if (!wasIntentional || error) {
        this.ports.onEarExited?.(canonicalId, code, signal, error);
      }
    };

    if (existingRec) {
      this.ports.upsertMeeting?.({
        ...existingRec,
        active_at: existingRec.active_at ?? startedAt,
      });
    } else {
      this.ports.upsertMeeting?.({
        id: canonicalId,
        cal_event: this.meetingMeta.get(canonicalId)?.title ?? null,
        started_at: startedAt,
        ended_at: null,
        dir: meetingDir,
        whispers: 0,
        active_at: startedAt,
      });
    }

    if (this.ports.spawnEar) {
      const handle = this.ports.spawnEar({
        meetingId: canonicalId,
        meetingDir,
        contextPath,
        engineUrl: this.engineUrl,
        startedAt,
        configPath,
        promptPath,
        config,
        cliArgs,
        onExit: handleChildExit,
      });
      if (handle) {
        this.earProcesses.set(canonicalId, handle);
        return { started: true, configPath, promptPath, cliArgs };
      }
      return { started: false, configPath, promptPath, cliArgs };
    }

    // v5 Native macOS Audio Capture (Core Audio Process Tap + AVAudioEngine inside SpyMac)
    // Replaces broken Python `spy-ear` (code=2) with zero-Python dual-track recording & RMS monitoring!
    const repoRoot = join(ENGINE_ROOT, '..');
    const nativeSpyMacBin = resolveNativeSpyMacBin(repoRoot);
    if (nativeSpyMacBin) {
      const nativeArgs = [
        '--capture-audio',
        '--meeting-id',
        canonicalId,
        '--out-dir',
        meetingDir,
      ];
      const child: ChildProcess = spawn(nativeSpyMacBin, nativeArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrTail = (stderrTail + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-1024);
      });
      const waitForExit = new Promise<void>((resolveExit) => {
        child.once('exit', (code, signal) => {
          const err = code && code !== 0 && stderrTail.trim() ? new Error(stderrTail.trim()) : undefined;
          handleChildExit(code, signal, err);
          resolveExit();
        });
        child.once('error', (err) => {
          handleChildExit(null, null, err);
          resolveExit();
        });
      });
      this.earProcesses.set(canonicalId, {
        pid: child.pid,
        waitForExit,
        kill: (sig = 'SIGTERM') => {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        },
      });
      return { started: true, configPath, promptPath, cliArgs: nativeArgs };
    }

    if (!existsSync(this.earScriptPath)) {
      return { started: false, configPath, promptPath, cliArgs };
    }

    const earDir = dirname(this.earScriptPath);
    const candidatePythons = [
      process.env.AIU_SPY_EAR_PYTHON?.trim(),
      join(earDir, '.venv', 'bin', 'python3'),
      expandHomePath('~/.aiu-spy/venv/bin/python3'),
    ].filter((p): p is string => Boolean(p));
    const earPython = candidatePythons.find((p) => existsSync(p));
    if (!earPython) {
      handleChildExit(
        null,
        null,
        new Error('未找到原生 SpyMac 音频模块或语音虚拟环境，请先构建 SpyMac.app'),
      );
      return { started: false, configPath, promptPath, cliArgs };
    }

    const child: ChildProcess = spawn(earPython, cliArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    let pyStderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      pyStderr = (pyStderr + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-1024);
    });
    const waitForExit = new Promise<void>((resolveExit) => {
      child.once('exit', (code, signal) => {
        const err = code && code !== 0 && pyStderr.trim() ? new Error(pyStderr.trim()) : undefined;
        handleChildExit(code, signal, err);
        resolveExit();
      });
      child.once('error', (err) => {
        handleChildExit(null, null, err);
        resolveExit();
      });
    });

    this.earProcesses.set(canonicalId, {
      pid: child.pid,
      waitForExit,
      kill: (sig = 'SIGTERM') => {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      },
    });
    return { started: true, configPath, promptPath, cliArgs };
  }

  /**
   * P1-14 / R2-05 / R3-26 / R4-18: Sends `SIGTERM` AND awaits actual child drain/exit up to `timeoutMs`.
   * - Keeps the handle in `this.earProcesses` UNTIL `waitForExit` actually resolves!
   * - Escalates to `SIGKILL` after grace timeout and records `partial_capture = true`.
   * - On post-`SIGKILL` reap timeout, DOES NOT delete the handle — returns
   *   `{ stopped: false, partialCapture: true, timedOut: true, reason: 'ear_reap_timeout' }`!
   */
  async stopEar(meetingId: string, timeoutMs = 60_000): Promise<StopEarResult> {
    const canonicalId = this.resolveCanonicalMeetingId(meetingId);
    const handle = this.earProcesses.get(canonicalId);
    if (!handle) {
      return {
        stopped: true,
        partialCapture: this.partialCaptureMeetings.has(canonicalId),
        timedOut: false,
      };
    }

    this.intentionalStops.add(canonicalId);

    try {
      handle.kill('SIGTERM');
    } catch {
      // ignore
    }

    if (!handle.waitForExit) {
      // R4-18: Positive exit confirmation is required — NEVER return `stopped: true` without awaiting exit!
      // Keep the handle registered and persist `partial_capture = true`.
      this.partialCaptureMeetings.add(canonicalId);
      const rec = this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
      if (rec) {
        this.ports.upsertMeeting?.({ ...rec, partial_capture: true });
      }
      return {
        stopped: false,
        partialCapture: true,
        timedOut: false,
        reason: 'missing_exit_confirmation',
      };
    }

    let exited = false;
    let forcedKill = false;
    let timer: NodeJS.Timeout | undefined;
    const exitPromise = handle.waitForExit.then(() => {
      exited = true;
    });

    try {
      await Promise.race([
        exitPromise,
        new Promise<void>((resolveTimeout) => {
          timer = setTimeout(() => {
            forcedKill = true;
            try {
              handle.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolveTimeout();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (exited) {
      if (this.earProcesses.get(canonicalId) === handle) {
        this.earProcesses.delete(canonicalId);
      }
      this.intentionalStops.delete(canonicalId);
      const isPartial = forcedKill || this.partialCaptureMeetings.has(canonicalId);
      if (isPartial) {
        const rec = this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
        if (rec && !rec.partial_capture) {
          this.ports.upsertMeeting?.({ ...rec, partial_capture: true });
        }
      }
      return { stopped: true, partialCapture: isPartial, timedOut: forcedKill };
    }

    // Forced kill path: mark partial capture (in memory & durable store) and wait for OS reap
    this.partialCaptureMeetings.add(canonicalId);
    const partialRec = this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
    if (partialRec) {
      this.ports.upsertMeeting?.({ ...partialRec, partial_capture: true });
    }
    let reapTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exitPromise,
        new Promise<void>((resolveReap) => {
          reapTimer = setTimeout(resolveReap, 1_500);
          reapTimer.unref?.();
        }),
      ]);
    } finally {
      if (reapTimer) clearTimeout(reapTimer);
    }

    if (exited) {
      if (this.earProcesses.get(canonicalId) === handle) {
        this.earProcesses.delete(canonicalId);
      }
      this.intentionalStops.delete(canonicalId);
      return { stopped: true, partialCapture: true, timedOut: true };
    }

    // R4-18: Child exit is still unconfirmed after SIGKILL reap timeout -> KEEP handle in `earProcesses`
    // until `waitForExit` actually settles, and report `{ stopped: false }` so caller keeps digest retryable!
    void exitPromise.finally(() => {
      if (this.earProcesses.get(canonicalId) === handle) {
        this.earProcesses.delete(canonicalId);
      }
      this.intentionalStops.delete(canonicalId);
    });

    return {
      stopped: false,
      partialCapture: true,
      timedOut: true,
      reason: 'ear_reap_timeout',
    };
  }

  /**
   * R4-23: Serializes post-meeting digest & minutes reconciliation per canonical meeting ID
   * so a late local-transcript digest can NEVER overwrite a completed official-minutes revision!
   */
  private async withMeetingDigestLock<T>(canonicalId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.digestLocks.get(canonicalId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const chain = prev.catch(() => {}).then(() => gate);
    this.digestLocks.set(canonicalId, chain);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.digestLocks.get(canonicalId) === chain) {
        this.digestLocks.delete(canonicalId);
      }
    }
  }

  wasPartialCapture(meetingId: string): boolean {
    const canonicalId = this.resolveCanonicalMeetingId(meetingId);
    if (this.partialCaptureMeetings.has(canonicalId)) return true;
    const rec = this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
    return Boolean(rec?.partial_capture);
  }

  isEarRunning(meetingId: string): boolean {
    const canonicalId = this.resolveCanonicalMeetingId(meetingId);
    return this.earProcesses.has(canonicalId);
  }

  async onWhisper(whisper: WhisperEntry): Promise<{ watchNudgeSent: boolean }> {
    this.ports.recordWhisper?.(whisper);

    if (isWatchNudgeWhisper(whisper)) {
      const sent = await this.notifier.sendWatchNudge(`${whisper.icon} ${whisper.text}`);
      return { watchNudgeSent: sent };
    }

    return { watchNudgeSent: false };
  }

  async generatePostMeetingDigest(
    meetingId: string,
    opts: {
      title?: string;
      chatId?: string;
      vcMeetingId?: string;
      calEventId?: string;
      minutesText?: string;
      minutesToken?: string;
      reconciledFromMinutes?: boolean;
      forceRegenerate?: boolean;
      partialCapture?: boolean;
    } = {},
  ): Promise<{
    ok: boolean;
    digestSuccess: boolean;
    card?: Card;
    digest?: MeetingDigestOutput;
    skipped?: boolean;
    partialCapture?: boolean;
    error?: string;
  }> {
    const canonicalId = this.linkMeetingIds(meetingId, {
      calEventId: opts.calEventId,
      vcMeetingId: opts.vcMeetingId,
      minuteToken: opts.minutesToken,
      chatId: opts.chatId,
    });

    return this.withMeetingDigestLock(canonicalId, () =>
      this.generatePostMeetingDigestLocked(canonicalId, opts),
    );
  }

  private async generatePostMeetingDigestLocked(
    canonicalId: string,
    opts: {
      title?: string;
      chatId?: string;
      vcMeetingId?: string;
      calEventId?: string;
      minutesText?: string;
      minutesToken?: string;
      reconciledFromMinutes?: boolean;
      forceRegenerate?: boolean;
      partialCapture?: boolean;
    },
  ): Promise<{
    ok: boolean;
    digestSuccess: boolean;
    card?: Card;
    digest?: MeetingDigestOutput;
    skipped?: boolean;
    partialCapture?: boolean;
    error?: string;
  }> {
    const threadKey = `meeting:${canonicalId}`;
    const meetingRec =
      this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;

    // R4-23: Under the per-meeting lock, official minutes reconciliation ALWAYS takes precedence!
    // A late local-transcript digest (`!opts.reconciledFromMinutes`) MUST NEVER overwrite an
    // existing official-minutes card revision!
    const existingDigest = this.finalizedDigests.get(canonicalId);
    const persistedCard = this.ports.getCard?.(threadKey) ?? null;
    if (!opts.reconciledFromMinutes) {
      if (existingDigest?.reconciled === true) {
        return { ok: true, digestSuccess: true, ...existingDigest, skipped: true };
      }
      if (persistedCard?.detail?.reconciled_from_minutes === true) {
        return {
          ok: true,
          digestSuccess: true,
          card: persistedCard,
          digest: existingDigest?.digest,
          skipped: true,
          partialCapture: Boolean(
            opts.partialCapture ||
              this.partialCaptureMeetings.has(canonicalId) ||
              meetingRec?.partial_capture,
          ),
        };
      }
    }

    // P1-14 / R3-26 / R4-18: Await actual ear child exit before reading transcript.jsonl!
    const stopRes = await this.stopEar(canonicalId);
    const latestMeetingRec =
      this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? meetingRec;
    const partialCapture = Boolean(
      opts.partialCapture ||
        stopRes.partialCapture ||
        this.partialCaptureMeetings.has(canonicalId) ||
        latestMeetingRec?.partial_capture,
    );
    if (!stopRes.stopped) {
      return {
        ok: false,
        digestSuccess: false,
        partialCapture: true,
        error: stopRes.reason ?? 'ear_reap_timeout',
      };
    }

    if (existingDigest && !opts.reconciledFromMinutes && !opts.forceRegenerate) {
      return { ok: true, digestSuccess: true, ...existingDigest, skipped: true };
    }

    const meta = this.meetingMeta.get(canonicalId);
    const meetingDir =
      latestMeetingRec?.dir ?? join(this.meetingsDir, canonicalId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    const title = opts.title ?? meta?.title ?? latestMeetingRec?.cal_event ?? `会议 ${canonicalId}`;

    const resolvedChatId =
      validFeishuChatId(opts.chatId) ??
      validFeishuChatId(meta?.chat_id) ??
      validFeishuChatId(latestMeetingRec?.chat_id);

    const contextPath = join(meetingDir, 'context.md');
    const contextText = existsSync(contextPath) ? readFileSync(contextPath, 'utf8') : '';

    // R27 P1-11: Always merge SQLite transcripts with local `transcript.jsonl` on disk so a single
    // successful HTTP POST can NEVER mask other turns whose transient HTTP POSTs failed!
    const dbTranscripts: TranscriptEntry[] = this.ports.getTranscripts?.(canonicalId) ?? [];
    const jsonlPath = join(meetingDir, 'transcript.jsonl');
    const diskTranscripts: TranscriptEntry[] = existsSync(jsonlPath)
      ? readFileSync(jsonlPath, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l) as TranscriptEntry;
            } catch {
              // R32 P1-9: Recover trailing complete JSON object if an earlier nonblocking/pipe write left a prefix
              for (let idx = l.indexOf('{', 1); idx >= 0; idx = l.indexOf('{', idx + 1)) {
                try {
                  const cand = JSON.parse(l.slice(idx)) as TranscriptEntry;
                  if (cand && typeof cand === 'object' && typeof cand.text === 'string') {
                    return cand;
                  }
                } catch {
                  // continue scanning
                }
              }
              return null;
            }
          })
          .filter((x): x is TranscriptEntry => x !== null)
      : [];
    const mergedByKey = new Map<string, TranscriptEntry>();
    for (const t of [...dbTranscripts, ...diskTranscripts]) {
      if (!t || typeof t.text !== 'string' || !t.text.trim()) continue;
      const key = `${t.track ?? 'them'}|${t.started_at ?? 0}|${t.ended_at ?? 0}|${t.text.trim()}`;
      if (!mergedByKey.has(key)) {
        mergedByKey.set(key, t);
      }
    }
    const transcripts: TranscriptEntry[] = Array.from(mergedByKey.values()).sort((a, b) => {
      const startDiff = (a.started_at ?? 0) - (b.started_at ?? 0);
      if (startDiff !== 0) return startDiff;
      return (a.ended_at ?? 0) - (b.ended_at ?? 0);
    });

    const bookmarkedWhispers = this.ports.getBookmarkedWhispers?.(canonicalId) ?? [];

    const promptPath = join(this.promptsDir, 'meeting-digest.md');
    const schemaPath = join(this.schemasDir, 'meeting-digest.json');
    const template = existsSync(promptPath)
      ? readFileSync(promptPath, 'utf8')
      : 'Summarize the meeting decisions, action items (flagging missing owners), and open questions.';

    const prompt = [
      template,
      '',
      `## Meeting: ${title} (${canonicalId})`,
      contextText ? `\n## Pre-Meeting Context\n${contextText.slice(0, 6000)}` : '',
      '',
      '## Dual-Track Transcript',
      transcripts.length > 0
        ? transcripts.map((t) => `[${t.track}${t.speaker ? `/${t.speaker}` : ''}] ${t.text}`).join('\n')
        : '(无本地逐字稿)',
      '',
      '## Bookmarked Whispers (⌥⌘J)',
      bookmarkedWhispers.length > 0
        ? bookmarkedWhispers.map((w) => `- ${w.icon} ${w.text}`).join('\n')
        : '(无标记项)',
      opts.minutesText
        ? `\n## Official Feishu Minutes (${opts.minutesToken ?? 'minutes'})\n${opts.minutesText.slice(0, 12_000)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.codex.exec<MeetingDigestOutput>({
      cwd: existsSync(meetingDir) ? meetingDir : process.cwd(),
      sandbox: 'read-only',
      skipGitRepoCheck: true,
      prompt,
      outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
      model: this.triggers.codex?.model,
      stallTimeoutMs: 60_000,
    });

    // R3-26: NEVER fabricate a fallback digest card and pretend completion when Codex failed!
    if (!res.ok || !res.output) {
      return {
        ok: false,
        digestSuccess: false,
        partialCapture,
        error: res.error || 'meeting_digest_codex_failed',
      };
    }

    const digest: MeetingDigestOutput = res.output;

    const missingOwners = digest.action_items.filter((a) => a.missing_owner || !a.owner.trim());
    const missingOwnerTag =
      missingOwners.length > 0 ? `（⚠️ ${missingOwners.length} 项缺 Owner）` : '';

    // P1-16 / R3-29: Use shared timezone-aware `normalizeTodoDue` + strict `resolveLarkAssignee`
    const timeZone = this.triggers.active_hours.timezone ?? 'Asia/Shanghai';
    const nowMs = this.now();
    const todoOps: ExecutionOp[] = digest.action_items.map((item) => {
      const resolvedDue = normalizeTodoDue(item.ddl, timeZone, nowMs);
      const resolvedAssignee = resolveLarkAssignee(item.owner);
      const params: Record<string, unknown> = {
        title: item.task,
        missing_owner: item.missing_owner || !item.owner.trim(),
        meeting_id: canonicalId,
      };
      if (resolvedDue) params.due = resolvedDue;
      if (resolvedAssignee) params.assignee = resolvedAssignee;
      return {
        op: 'todo.create',
        grant_kind: 'todo.create',
        target: canonicalId,
        params,
      };
    });

    const reconciledTag = opts.reconciledFromMinutes ? '（已用飞书妙记校正）' : '';
    const partialTag = partialCapture && !opts.reconciledFromMinutes ? '（⚠️ 录音非优雅退出，待妙记补齐）' : '';

    const evidenceItems = [
      `决定 ${digest.decisions.length} 项`,
      `待办 ${digest.action_items.length} 项${missingOwnerTag}`,
      `未决 ${digest.open_questions.length} 项`,
      ...(partialCapture ? ['录音进程曾超时强杀（partial_capture）'] : []),
      ...(opts.reconciledFromMinutes ? ['已用飞书妙记校正'] : []),
    ];

    const buttons: CardButton[] = [];
    if (resolvedChatId) {
      buttons.push({
        id: 'send_minutes',
        label: '发会议群纪要（草稿）',
        primary: true,
        ops: [
          {
            op: 'feishu.send',
            target: resolvedChatId,
            params: {
              chat_id: resolvedChatId,
              text: digest.group_message_draft,
            },
          },
        ],
      });
    }

    buttons.push({
      id: 'create_todos',
      label: '建待办',
      primary: !resolvedChatId,
      ops:
        todoOps.length > 0
          ? todoOps
          : [
              {
                op: 'todo.create',
                grant_kind: 'todo.create',
                target: canonicalId,
                params: { title: `${digest.title} 后续跟进`, meeting_id: canonicalId },
              },
            ],
    });
    buttons.push({ id: 'archive', label: '仅存档', action: 'dismiss' });

    const cardDetail: CardDetail & { partial_capture?: boolean } = {
      scenario: 's4_meeting',
      meeting_id: canonicalId,
      meeting_chat_id: resolvedChatId,
      meeting_vc_id: opts.vcMeetingId ?? meetingRec?.vc_meeting_id ?? undefined,
      meeting_minute_token: opts.minutesToken ?? meetingRec?.minute_token ?? undefined,
      reconciled_from_minutes: Boolean(opts.reconciledFromMinutes),
      ...(partialCapture ? { partial_capture: true } : {}),
      chat_id: resolvedChatId,
      draft: digest.group_message_draft,
      original_draft: digest.group_message_draft,
      evidence: [
        ...(partialCapture ? ['⚠️ 录音进程未能在宽限期内优雅退出（partial_capture）'] : []),
        ...digest.decisions.map((d) => `决定：${d}`),
        ...digest.action_items.map(
          (a) => `待办：${a.task} [Owner:${a.owner || '缺失 ⚠️'} DDL:${a.ddl || '待定'}]`,
        ),
        ...digest.open_questions.map((q) => `未决：${q}`),
      ],
    };

    const card = this.ports.upsertCard({
      thread_key: threadKey,
      type: 'ready',
      channel: 'decide',
      lines: [
        `【会后纪要·${truncate(digest.title, 14)}】${truncate(digest.summary, 18)}${reconciledTag}${partialTag}`,
        `证据：${evidenceItems.join(' · ')}`,
        missingOwners.length > 0
          ? `缺 Owner：${truncate(missingOwners.map((m) => m.task).join('；'), 58)}`
          : `已做：整理逐字稿与 ${bookmarkedWhispers.length} 条 ⌥⌘J 标记`,
        `草稿：${truncate(digest.group_message_draft, 64)}`,
        `因为：${opts.reconciledFromMinutes ? '飞书妙记已生成，原地校正纪要卡' : '散会 60 秒内自动汇总纪要'}`,
      ],
      buttons,
      links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
      codex_thread: res.threadId,
      detail: cardDetail,
    });

    if (meetingRec) {
      this.ports.upsertMeeting?.({
        ...meetingRec,
        ended_at: meetingRec.ended_at ?? nowMs,
        chat_id: resolvedChatId ?? meetingRec.chat_id ?? null,
        vc_meeting_id: opts.vcMeetingId ?? meetingRec.vc_meeting_id ?? null,
        minute_token: opts.minutesToken ?? meetingRec.minute_token ?? null,
      });
    }

    const result = { ok: true, digestSuccess: true, card, digest, partialCapture };
    this.finalizedDigests.set(canonicalId, {
      card,
      digest,
      reconciled: Boolean(opts.reconciledFromMinutes),
      partialCapture,
    });
    return result;
  }

  /**
   * P1-13 / R3-28: Fetches real minutes content via `lark-cli vc +notes` (requiring documented
   * structured transcript/notes fields or token-scoped artifact files — NEVER arbitrary plain stdout
   * diagnostics or metadata-only `minutes minutes get` JSON!).
   * Uses `lark-cli minutes minutes get --as user --params '{"minute_token":"<token>"}' --json`
   * strictly for minute metadata identification (e.g., title/token validation).
   */
  async reconcileWithMinutes(
    meetingId: string,
    minutesToken: string,
    providedMinutesText?: string,
    opts: { vcMeetingId?: string; calEventId?: string; chatId?: string } = {},
  ): Promise<{ upgraded: boolean; card?: Card; digest?: MeetingDigestOutput; reason?: string }> {
    const canonicalId = this.linkMeetingIds(meetingId, {
      vcMeetingId: opts.vcMeetingId,
      calEventId: opts.calEventId,
      minuteToken: minutesToken,
      chatId: opts.chatId,
    });
    const meetingRec =
      this.ports.getMeeting?.(canonicalId) ?? this.ports.findMeetingByAlias?.(canonicalId) ?? null;
    const meetingDir =
      meetingRec?.dir ?? join(this.meetingsDir, canonicalId.replace(/[^a-zA-Z0-9_-]/g, '_'));

    let minutesText = providedMinutesText?.trim() ?? '';
    if (minutesText && !isSubstantiveMinutesText(minutesText)) {
      minutesText = '';
    }

    if (!minutesText && this.ports.fetchOfficialMinutes) {
      const fetched = (await this.ports.fetchOfficialMinutes(minutesToken))?.trim() ?? '';
      if (isSubstantiveMinutesText(fetched)) {
        minutesText = fetched;
      }
    }

    let minuteTitleFromMetadata: string | undefined;

    if (!minutesText && this.cmd && minutesToken.trim()) {
      const cleanToken = minutesToken.trim();
      const notesDir = join(meetingDir, 'vc-notes', cleanToken.replace(/[^a-zA-Z0-9_-]/g, '_'));
      mkdirSync(notesDir, { recursive: true });
      const notesArgs = [
        'vc',
        '+notes',
        '--as',
        'user',
        '--minute-tokens',
        cleanToken,
        '--output-dir',
        notesDir,
        '--overwrite',
        '--json',
      ];
      if (this.triggers.feishu.app_profile) {
        notesArgs.push('--profile', this.triggers.feishu.app_profile);
      }
      const notesRes = await this.cmd.run('lark-cli', notesArgs, { timeoutMs: 25_000 }).catch(() => null);
      if (notesRes && notesRes.code === 0) {
        minutesText = this.extractNotesOutput(notesDir, notesRes.stdout, cleanToken);
      }

      // R3-28: `minutes minutes get` is metadata-only in lark-cli — call strictly to identify/validate
      // the minute metadata (never treating metadata-only responses as transcript content!).
      if (!minutesText) {
        const getArgs = [
          'minutes',
          'minutes',
          'get',
          '--as',
          'user',
          '--params',
          JSON.stringify({ minute_token: cleanToken }),
          '--json',
        ];
        if (this.triggers.feishu.app_profile) {
          getArgs.push('--profile', this.triggers.feishu.app_profile);
        }
        const getRes = await this.cmd.run('lark-cli', getArgs, { timeoutMs: 20_000 }).catch(() => null);
        if (getRes && getRes.code === 0 && getRes.stdout.trim()) {
          minuteTitleFromMetadata = this.extractMinuteTitleMetadata(getRes.stdout, cleanToken);
        }
      }
    }

    if (!minutesText || !isSubstantiveMinutesText(minutesText)) {
      return {
        upgraded: false,
        reason: minuteTitleFromMetadata
          ? `仅获取到妙记元数据（${minuteTitleFromMetadata}），暂无正文逐字稿，保留原纪要卡`
          : '未获取到有效飞书妙记正文内容，保留原纪要卡',
      };
    }

    const updated = await this.generatePostMeetingDigest(canonicalId, {
      title: minuteTitleFromMetadata,
      vcMeetingId: opts.vcMeetingId,
      calEventId: opts.calEventId,
      chatId: opts.chatId,
      minutesText,
      minutesToken,
      reconciledFromMinutes: true,
      forceRegenerate: true,
    });

    if (!updated.ok || !updated.digestSuccess || !updated.card) {
      return {
        upgraded: false,
        reason: updated.error || '妙记校正汇总失败，保留原纪要卡',
      };
    }

    return {
      upgraded: true,
      card: updated.card,
      digest: updated.digest,
    };
  }

  private extractMinuteTitleMetadata(rawStdout: string, expectedToken?: string): string | undefined {
    try {
      const parsed = JSON.parse(rawStdout.trim()) as Record<string, unknown>;
      if (typeof parsed.code === 'number' && parsed.code !== 0) return undefined;
      const data = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
      const minute = (data.minute as Record<string, unknown> | undefined) ?? {};
      const respToken = String(data.minute_token ?? minute.token ?? '').trim();
      if (expectedToken && respToken && respToken !== expectedToken) return undefined;
      const title = String(minute.title ?? data.title ?? '').trim();
      return title || undefined;
    } catch {
      return undefined;
    }
  }

  private extractNotesOutput(notesDir: string, stdout: string, minuteToken: string): string {
    try {
      const files = readdirSync(notesDir)
        .filter((f) => /\.(?:md|txt|json)$/i.test(f))
        .sort();
      const contents: string[] = [];
      for (const f of files) {
        const raw = readFileSync(join(notesDir, f), 'utf8').trim();
        if (!raw) continue;
        if (f.endsWith('.json')) {
          const extracted = this.extractMinutesJsonText(raw, minuteToken);
          if (extracted && isSubstantiveMinutesText(extracted)) {
            contents.push(extracted);
          }
        } else if (isSubstantiveMinutesText(raw)) {
          contents.push(raw);
        }
      }
      if (contents.length > 0) {
        return contents.join('\n\n');
      }
    } catch {
      // fall through to structured stdout parsing
    }
    return this.extractMinutesJsonText(stdout, minuteToken);
  }

  /**
   * P1-13 / R3-28: Strictly extracts ONLY documented structured transcript/notes fields
   * (`transcript`, `paragraphs`, `segments`, `notes`, `content`) from valid JSON!
   * NEVER falls back to arbitrary non-JSON plain stdout text or metadata-only fields (`title`/`url`)!
   */
  private extractMinutesJsonText(rawStdout: string, expectedToken?: string): string {
    const trimmed = rawStdout.trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
      if (typeof parsed.code === 'number' && parsed.code !== 0) {
        return '';
      }
      const data = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
      const minute = (data.minute as Record<string, unknown> | undefined) ?? {};

      // If response explicitly names a different minute_token, reject it!
      const respToken = String(data.minute_token ?? minute.token ?? '').trim();
      if (expectedToken && respToken && respToken !== expectedToken) {
        return '';
      }

      const candidates: unknown[] = [
        data.transcript,
        data.notes,
        data.content,
        minute.transcript,
        minute.notes,
        minute.content,
      ];

      // Support structured paragraphs/segments arrays
      const paragraphs = (data.paragraphs ?? minute.paragraphs ?? data.segments ?? minute.segments) as unknown;
      if (Array.isArray(paragraphs) && paragraphs.length > 0) {
        const joined = paragraphs
          .map((p) => {
            if (typeof p === 'string') return p.trim();
            if (p && typeof p === 'object') {
              const po = p as Record<string, unknown>;
              return String(po.text ?? po.content ?? '').trim();
            }
            return '';
          })
          .filter(Boolean)
          .join('\n');
        if (joined) candidates.unshift(joined);
      }

      for (const c of candidates) {
        if (typeof c === 'string' && isSubstantiveMinutesText(c)) {
          return c.trim();
        }
      }
      return '';
    } catch {
      // R3-28: NEVER accept arbitrary non-JSON stdout diagnostic strings as transcript text!
      return '';
    }
  }
}

export interface MeetingControlRequest {
  action: 'pause' | 'resume' | 'start_manual' | 'end_now' | 'ask';
  question?: string;
  title?: string;
  chat_id?: string;
}

export interface MeetingControlResult {
  ok: boolean;
  meeting_id: string;
  session_key: string;
  session: SessionSummary | null;
  paused?: boolean;
  ear_running?: boolean;
  answer?: string;
  whisper?: WhisperEntry | null;
  summary_message?: SessionMessage | null;
  error?: string;
}

export interface MeetingRoomCoordinatorOptions {
  db: SpyDb;
  bus: EventBus;
  meetingRunner: MeetingJobRunner;
  delegation?: DelegationEngine;
  meetingsDir?: string;
  onAskQuestion?: (ctx: {
    meetingId: string;
    sessionKey: string;
    question: string;
    recentTranscripts: TranscriptEntry[];
    contextPath?: string;
  }) => Promise<{ answer: string; talkingPoints?: string[]; sourceQuote?: string }>;
  onMeetingClosedOut?: (meetingId: string, title: string, digest?: MeetingDigestOutput) => Promise<void> | void;
  onBadgeChanged?: () => void;
  now?: () => number;
}

/**
 * Ghost Lark 2.0 Full-Lifecycle Meeting Room Coordinator (`scheduled` -> `live` -> `ended`):
 * - Q13: Auto-creates and enters a live `meeting:<id>` room as soon as active meeting audio is detected.
 * - Supports instant per-meeting pause/resume without killing the session.
 * - Q10: Mid-meeting `ask` looks up code/docs, appends findings into `context.md` for `ear/grill.py` hot-reload,
 *   and emits a `qa_reply` `whisper` straight back to the screen-share-invisible HUD.
 * - Mirrors live transcripts & advisor whispers directly into `session_messages` and lands post-meeting
 *   structured summary + follow-up `Matter`s in the SAME room session + target chats.
 */
export class MeetingRoomCoordinator {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly meetingRunner: MeetingJobRunner;
  private readonly delegation?: DelegationEngine;
  private readonly meetingsDir: string;
  private readonly onAskQuestion?: MeetingRoomCoordinatorOptions['onAskQuestion'];
  private readonly onMeetingClosedOut?: MeetingRoomCoordinatorOptions['onMeetingClosedOut'];
  private readonly onBadgeChanged?: () => void;
  private readonly now: () => number;

  private readonly pausedMeetings = new Set<string>();
  private activeMeetingId: string | null = null;

  constructor(opts: MeetingRoomCoordinatorOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.meetingRunner = opts.meetingRunner;
    this.delegation = opts.delegation;
    this.meetingsDir = expandHomePath(opts.meetingsDir ?? '~/.aiu-spy/meetings');
    this.onAskQuestion = opts.onAskQuestion;
    this.onMeetingClosedOut = opts.onMeetingClosedOut;
    this.onBadgeChanged = opts.onBadgeChanged;
    this.now = opts.now ?? (() => Date.now());
  }

  getActiveMeetingState(): {
    meeting_id: string | null;
    session_key: string | null;
    in_meeting: boolean;
    paused: boolean;
  } {
    const id = this.activeMeetingId;
    if (!id) {
      return { meeting_id: null, session_key: null, in_meeting: false, paused: false };
    }
    const rec = this.db.getMeeting(id);
    if (rec?.ended_at) {
      this.activeMeetingId = null;
      this.pausedMeetings.delete(id);
      return { meeting_id: null, session_key: null, in_meeting: false, paused: false };
    }
    return {
      meeting_id: id,
      session_key: `meeting:${id}`,
      in_meeting: true,
      paused: this.pausedMeetings.has(id),
    };
  }

  syncPreloadedMeeting(meeting: CalendarMeetingEvent, meetingDir: string, contextPath: string): SessionSummary {
    const ts = this.now();
    const sessionKey = `meeting:${meeting.id}`;
    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'meeting',
        subkind: 'scheduled',
        title: `🎙️ ${meeting.title}`,
        subtitle: '会前预载就绪 · 入会后自动听会',
        avatar_text: '🎙️',
        pinned_rank: 150,
        attention_state: 'watching',
        last_message_preview: `已预载日程与关联文档（${(meeting.doc_urls ?? []).length} 篇）`,
        last_message_sender: '会议室',
        last_activity_at: ts,
        metadata: {
          meeting_id: meeting.id,
          meeting_title: meeting.title,
          meeting_dir: meetingDir,
          context_path: contextPath,
          chat_id: meeting.chat_id ?? null,
          attendees: meeting.attendees ?? [],
          doc_urls: meeting.doc_urls ?? [],
          meeting_paused: false,
        },
      },
      ts,
    );
    this.bus.emit({ type: 'session.updated', session: sess });
    return sess;
  }

  /**
   * Q13: Auto-creates/activates a live Meeting Room whenever active meeting audio/state is detected.
   */
  ensureAutoLiveMeeting(opts: { frontApp?: string; title?: string; chatId?: string } = {}): {
    meetingId: string;
    session: SessionSummary;
    earStarted: boolean;
  } {
    const ts = this.now();
    if (this.activeMeetingId) {
      const existingRec = this.db.getMeeting(this.activeMeetingId);
      if (existingRec && !existingRec.ended_at) {
        const sess = this.db.getSession(`meeting:${this.activeMeetingId}`);
        if (sess) {
          return {
            meetingId: this.activeMeetingId,
            session: sess,
            earStarted: this.meetingRunner.isEarRunning(this.activeMeetingId),
          };
        }
      }
    }

    const pending = this.db.findPendingMeetingForCapture(ts);
    const meetingId = pending?.id ?? `mtg_live_${ts}`;
    const title =
      opts.title?.trim() ||
      pending?.cal_event?.trim() ||
      `即时会议（${opts.frontApp?.trim() || '飞书会议'}）`;
    const meetingDir =
      pending?.dir || join(this.meetingsDir, meetingId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    mkdirSync(meetingDir, { recursive: true });
    const contextPath = join(meetingDir, 'context.md');
    if (!existsSync(contextPath)) {
      writeFileSync(
        contextPath,
        `# Meeting Context: ${title}\n- Meeting ID: ${meetingId}\n- Auto-started: ${new Date(ts).toISOString()}\n\n## Runtime Findings\n`,
        'utf8',
      );
    }

    if (!pending) {
      this.db.upsertMeeting({
        id: meetingId,
        cal_event: title,
        started_at: ts,
        ended_at: null,
        dir: meetingDir,
        whispers: 0,
        chat_id: opts.chatId ?? null,
        vc_meeting_id: null,
        minute_token: null,
        active_at: ts,
      });
    }

    const isPaused = this.pausedMeetings.has(meetingId);
    const earStarted = isPaused
      ? false
      : this.meetingRunner.startEarCapture(meetingId, {
          startedAt: ts,
          meetingDir,
          contextPath,
        }).started;

    this.activeMeetingId = meetingId;
    const sessionKey = `meeting:${meetingId}`;
    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'meeting',
        subkind: isPaused ? 'paused' : 'live',
        title: title.startsWith('🎙️') ? title : `🎙️ ${title}`,
        subtitle: isPaused ? '⏸ 已暂停本场听会' : '🔴 听会中 · 隐形 HUD 实时参谋',
        avatar_text: '🎙️',
        pinned_rank: 250,
        attention_state: isPaused ? 'watching' : 'investigating',
        last_message_preview: isPaused ? '本场听会已暂停' : '分身已无感进场听会，随时可在下方提问',
        last_message_sender: '会议室',
        last_activity_at: ts,
        metadata: {
          meeting_id: meetingId,
          meeting_title: title,
          meeting_dir: meetingDir,
          context_path: contextPath,
          chat_id: opts.chatId ?? pending?.chat_id ?? null,
          meeting_paused: isPaused,
          ear_running: earStarted,
        },
      },
      ts,
    );
    this.bus.emit({ type: 'session.updated', session: sess });
    this.onBadgeChanged?.();
    return { meetingId, session: sess, earStarted };
  }

  isMeetingPaused(meetingId: string): boolean {
    const canonicalId = this.meetingRunner.resolveCanonicalMeetingId(meetingId);
    return this.pausedMeetings.has(meetingId) || this.pausedMeetings.has(canonicalId);
  }

  /**
   * Synchronizes a preloaded calendar meeting into live state when `maybeStartPendingMeetingCapture`
   * starts ear capture, keeping `activeMeetingId`, `subkind: 'live'`, and `badge` 100% consistent.
   */
  attachLiveMeeting(meeting: {
    id: string;
    cal_event?: string | null;
    dir?: string | null;
    chat_id?: string | null;
  }): SessionSummary {
    const ts = this.now();
    const canonicalId = this.meetingRunner.resolveCanonicalMeetingId(meeting.id);
    const isPaused = this.pausedMeetings.has(canonicalId);
    this.activeMeetingId = canonicalId;
    const sessionKey = `meeting:${canonicalId}`;
    const existing = this.db.getSession(sessionKey);
    const title = existing?.title || (meeting.cal_event ? `🎙️ ${meeting.cal_event}` : `🎙️ ${canonicalId}`);
    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'meeting',
        subkind: isPaused ? 'paused' : 'live',
        title,
        subtitle: isPaused ? '⏸ 已暂停本场听会' : '🔴 听会中 · 隐形 HUD 实时参谋',
        avatar_text: '🎙️',
        pinned_rank: 250,
        attention_state: isPaused ? 'watching' : 'investigating',
        last_message_preview: isPaused ? '本场听会已暂停' : '分身已自动进场听会，随时可在下方提问',
        last_message_sender: '会议室',
        last_activity_at: ts,
        metadata: {
          ...(existing?.metadata ?? {}),
          meeting_id: canonicalId,
          meeting_dir: meeting.dir ?? existing?.metadata?.meeting_dir,
          chat_id: meeting.chat_id ?? existing?.metadata?.chat_id ?? null,
          meeting_paused: isPaused,
          ear_running: !isPaused,
        },
      },
      ts,
    );
    this.bus.emit({ type: 'session.updated', session: sess });
    this.onBadgeChanged?.();
    return sess;
  }

  mirrorTranscript(entry: TranscriptEntry): SessionMessage {
    const canonicalId = this.meetingRunner.resolveCanonicalMeetingId(entry.meeting_id);
    const sessionKey = `meeting:${canonicalId}`;
    if (!this.db.getSession(sessionKey)) {
      this.db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'meeting',
          subkind: 'live',
          title: `🎙️ ${this.db.getMeeting(canonicalId)?.cal_event || canonicalId}`,
          subtitle: '🔴 听会中',
          avatar_text: '🎙️',
          pinned_rank: 250,
          attention_state: 'investigating',
          metadata: { meeting_id: canonicalId, meeting_paused: false },
        },
        entry.ended_at,
      );
    }

    const { message } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `tr_${entry.id ?? `${entry.started_at}_${entry.track}`}`,
      role: 'meeting_turn',
      sender_name: entry.speaker || (entry.track === 'me' ? '我' : '对方'),
      content: entry.text,
      rich_meta: { track: entry.track },
      created_at: entry.ended_at || this.now(),
    });

    const updatedSess = this.db.upsertSession(
      {
        session_key: sessionKey,
        last_message_preview: `${entry.track === 'me' ? '我' : (entry.speaker || '对方')}: ${entry.text}`.slice(0, 100),
        last_message_sender: entry.speaker || (entry.track === 'me' ? '我' : '对方'),
        last_activity_at: message.created_at,
      },
      this.now(),
    );
    this.bus.emit({ type: 'message.created', session_key: sessionKey, message });
    this.bus.emit({ type: 'session.updated', session: updatedSess });
    return message;
  }

  mirrorWhisper(whisper: WhisperEntry): SessionMessage {
    const canonicalId = this.meetingRunner.resolveCanonicalMeetingId(whisper.meeting_id);
    const sessionKey = `meeting:${canonicalId}`;
    if (!this.db.getSession(sessionKey)) {
      this.db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'meeting',
          subkind: 'live',
          title: `🎙️ ${this.db.getMeeting(canonicalId)?.cal_event || canonicalId}`,
          subtitle: '🔴 听会中',
          avatar_text: '🎙️',
          pinned_rank: 250,
          attention_state: 'investigating',
          metadata: { meeting_id: canonicalId, meeting_paused: false },
        },
        whisper.created_at,
      );
    }

    const { message } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id:
        whisper.id !== undefined
          ? `whisper:${whisper.id}`
          : `wh_${whisper.created_at}_${whisper.kind}`,
      role: 'meeting_insight',
      sender_name: '👻 会议参谋',
      content: `${whisper.icon} ${whisper.text}`,
      rich_meta: {
        advisor_kind: whisper.kind,
        ...(whisper.id !== undefined ? { whisper_id: whisper.id } : {}),
        bookmarked: Boolean(whisper.bookmarked),
        ...(whisper.source_quote ? { source_quote: whisper.source_quote } : {}),
        ...(whisper.talking_points ? { talking_points: whisper.talking_points } : {}),
      },
      created_at: whisper.created_at || this.now(),
    });
    this.bus.emit({ type: 'message.created', session_key: sessionKey, message });
    return message;
  }

  async syncMeetingCloseout(
    meetingId: string,
    digest: MeetingDigestOutput,
    opts: { chatId?: string } = {},
  ): Promise<SessionMessage> {
    const ts = this.now();
    const canonicalId = this.meetingRunner.resolveCanonicalMeetingId(meetingId);
    const sessionKey = `meeting:${canonicalId}`;
    const rec = this.db.getMeeting(canonicalId);
    const title = digest.title || rec?.cal_event || canonicalId;

    const lines: string[] = [
      `## 会议收口总结 · ${title}`,
      digest.summary,
    ];
    if (digest.decisions.length > 0) {
      lines.push('', '### 拍板决议');
      for (const d of digest.decisions) lines.push(`- ${d}`);
    }
    if (digest.action_items.length > 0) {
      lines.push('', '### 行动待办');
      for (const a of digest.action_items) {
        lines.push(`- [ ] ${a.task}（Owner: ${a.owner || '待认领'} · DDL: ${a.ddl || '待定'}）`);
      }
    }
    if (digest.open_questions.length > 0) {
      lines.push('', '### 遗留待澄清');
      for (const q of digest.open_questions) lines.push(`- ${q}`);
    }

    const summaryContent = lines.join('\n');
    const { message } = this.db.upsertSessionMessage({
      session_key: sessionKey,
      ext_id: `meeting_summary:${canonicalId}`,
      role: 'meeting_summary',
      sender_name: '👻 幕僚长 · 会后收口',
      content: summaryContent,
      rich_meta: {
        decisions: digest.decisions,
        action_items: digest.action_items,
        open_questions: digest.open_questions,
      },
      created_at: ts,
    });

    if (this.activeMeetingId === canonicalId) {
      this.activeMeetingId = null;
    }
    this.pausedMeetings.delete(canonicalId);

    const updatedSess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'meeting',
        subkind: 'ended',
        title: title.startsWith('🎙️') ? title : `🎙️ ${title}`,
        subtitle: `已结束 · ${digest.decisions.length} 项决议 · ${digest.action_items.length} 项待办`,
        pinned_rank: 50,
        attention_state: 'watching',
        last_message_preview: digest.summary.slice(0, 120),
        last_message_sender: '会后总结',
        last_activity_at: ts,
        metadata: {
          meeting_id: canonicalId,
          meeting_paused: false,
          ear_running: false,
          ended_at: ts,
        },
      },
      ts,
    );

    this.bus.emit({ type: 'message.created', session_key: sessionKey, message });
    this.bus.emit({ type: 'session.updated', session: updatedSess });

    // Create follow-up Matter in target group chat (or actionable Feishu Todo when no bound chat!)
    const targetChatId = validFeishuChatId(opts.chatId ?? rec?.chat_id);
    if (this.delegation && (digest.group_message_draft?.trim() || digest.action_items.length > 0)) {
      if (targetChatId && digest.group_message_draft?.trim()) {
        const targetSessionKey = `lark:${targetChatId}`;
        const targetSession = this.db.getSession(targetSessionKey);
        await this.delegation.createOrUpdateMatter({
          origin_session_key: targetSessionKey,
          origin_title: targetSession?.title ?? title,
          kind: 'meeting_followup',
          category: 'fact',
          priority: 'briefing',
          title: `会后同步纪要：${title.slice(0, 26)}`,
          judgment: `会议「${title}」已结束，已提炼 ${digest.decisions.length} 项决议和 ${digest.action_items.length} 项待办，草拟好群内同步消息待你确认。`,
          confidence: 0.9,
          draft_text: digest.group_message_draft.trim(),
          ops: [
            {
              op: 'feishu.send',
              target: targetChatId,
              params: { chat_id: targetChatId, text: digest.group_message_draft.trim() },
            },
          ],
          chain: [
            { session_key: sessionKey, label: `🎙️ ${title}`, kind: 'meeting' },
            { session_key: targetSessionKey, label: targetSession?.title ?? targetChatId, kind: 'lark' },
          ],
        });
      } else if (digest.action_items.length > 0) {
        // Ad-hoc meeting with no bound chat: create real reversible Feishu Todo ops instead of empty ops:[]
        const todoOps: ExecutionOp[] = digest.action_items.slice(0, 5).map((ai) => ({
          op: 'todo.create' as const,
          target: sessionKey,
          params: {
            title: `[${title.slice(0, 16)}] ${ai.task}`,
          },
        }));
        const todoDraft = digest.action_items
          .slice(0, 5)
          .map((ai) => `- ${ai.task}${ai.owner ? `（${ai.owner}）` : ''}`)
          .join('\n');
        await this.delegation.createOrUpdateMatter({
          origin_session_key: sessionKey,
          origin_title: `🎙️ ${title}`,
          kind: 'meeting_followup',
          category: 'fact',
          priority: 'briefing',
          title: `会后创建 ${todoOps.length} 条待办：${title.slice(0, 22)}`,
          judgment: `会议「${title}」未绑定飞书群，已将 ${todoOps.length} 项行动待办整理为飞书任务草稿待批准落库。`,
          confidence: 0.9,
          draft_text: todoDraft,
          ops: todoOps,
          force_approve: true,
          chain: [{ session_key: sessionKey, label: `🎙️ ${title}`, kind: 'meeting' }],
        });
      }
    }

    this.onBadgeChanged?.();
    await this.onMeetingClosedOut?.(canonicalId, title, digest);
    return message;
  }

  async control(meetingId: string, req: MeetingControlRequest): Promise<MeetingControlResult> {
    const ts = this.now();
    const rawId = meetingId.trim();
    const canonicalId =
      rawId === 'current' || rawId === 'active' || rawId === 'new' || rawId === 'live'
        ? (this.activeMeetingId ?? `mtg_manual_${ts}`)
        : this.meetingRunner.resolveCanonicalMeetingId(rawId);
    const sessionKey = `meeting:${canonicalId}`;

    if (req.action === 'start_manual') {
      const started = this.ensureAutoLiveMeeting({
        title: req.title || '手动开启会议室',
        chatId: req.chat_id,
      });
      return {
        ok: true,
        meeting_id: started.meetingId,
        session_key: started.session.session_key,
        session: started.session,
        paused: false,
        ear_running: started.earStarted,
      };
    }

    if (req.action === 'pause') {
      this.pausedMeetings.add(canonicalId);
      await this.meetingRunner.stopEar(canonicalId, 5_000).catch(() => {});
      const sess = this.db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'meeting',
          subkind: 'paused',
          subtitle: '⏸ 已暂停本场听会',
          attention_state: 'watching',
          metadata: { meeting_id: canonicalId, meeting_paused: true, ear_running: false },
        },
        ts,
      );
      this.bus.emit({ type: 'session.updated', session: sess });
      this.onBadgeChanged?.();
      return {
        ok: true,
        meeting_id: canonicalId,
        session_key: sessionKey,
        session: sess,
        paused: true,
        ear_running: false,
      };
    }

    if (req.action === 'resume') {
      this.pausedMeetings.delete(canonicalId);
      const rec = this.db.getMeeting(canonicalId);
      const res = this.meetingRunner.startEarCapture(canonicalId, {
        startedAt: rec?.started_at ?? ts,
        meetingDir: rec?.dir || undefined,
      });
      this.activeMeetingId = canonicalId;
      const sess = this.db.upsertSession(
        {
          session_key: sessionKey,
          kind: 'meeting',
          subkind: 'live',
          subtitle: '🔴 听会中 · 隐形 HUD 实时参谋',
          attention_state: 'investigating',
          metadata: { meeting_id: canonicalId, meeting_paused: false, ear_running: res.started },
        },
        ts,
      );
      this.bus.emit({ type: 'session.updated', session: sess });
      this.onBadgeChanged?.();
      return {
        ok: true,
        meeting_id: canonicalId,
        session_key: sessionKey,
        session: sess,
        paused: false,
        ear_running: res.started,
      };
    }

    if (req.action === 'ask') {
      const question = (req.question ?? '').trim();
      if (!question) {
        return {
          ok: false,
          meeting_id: canonicalId,
          session_key: sessionKey,
          session: this.db.getSession(sessionKey),
          error: 'question is required for action=ask',
        };
      }
      const details = this.db.getMeetingDetails(canonicalId);
      const recentTranscripts = details.transcripts.slice(-30);
      const sessBefore = this.db.getSession(sessionKey);
      const contextPath =
        (typeof sessBefore?.metadata?.context_path === 'string' && sessBefore.metadata.context_path) ||
        (details.meeting?.dir ? join(details.meeting.dir, 'context.md') : undefined);

      // Persist user's mid-meeting question in the meeting session
      const { message: userMsg } = this.db.upsertSessionMessage({
        session_key: sessionKey,
        ext_id: `mtg_ask_u_${ts}_${Math.random().toString(36).slice(2, 7)}`,
        role: 'whisper_user',
        sender_name: '我（会中提问）',
        content: question,
        rich_meta: {},
        created_at: ts,
      });
      this.bus.emit({ type: 'message.created', session_key: sessionKey, message: userMsg });

      let answerText = '';
      let talkingPoints: string[] | undefined;
      let sourceQuote: string | undefined;
      if (this.onAskQuestion) {
        const qa = await this.onAskQuestion({
          meetingId: canonicalId,
          sessionKey,
          question,
          recentTranscripts,
          contextPath,
        });
        answerText = qa.answer.trim();
        talkingPoints = qa.talkingPoints;
        sourceQuote = qa.sourceQuote;
      } else {
        answerText = `已收到会中问题「${question}」，当前暂无额外后台检索器，请参考会议上下文。`;
      }

      // Append newly discovered fact into context.md so `ear/grill.py` hot-reloads it!
      if (contextPath && existsSync(contextPath) && answerText) {
        try {
          appendFileSync(
            contextPath,
            `\n\n## Mid-Meeting Fact (${new Date(this.now()).toISOString()})\n- Q: ${question}\n- A: ${answerText}\n`,
            'utf8',
          );
        } catch {
          // ignore filesystem error
        }
      }

      // Emit `qa_reply` whisper so SpyMac screen-share-invisible HUD flashes the answer (Q10)!
      const savedWhisper = this.db.addWhisper({
        meeting_id: canonicalId,
        kind: 'qa_reply',
        icon: '💬',
        text: answerText.slice(0, 140),
        source_quote: sourceQuote,
        talking_points: talkingPoints,
        topic: question.slice(0, 24),
        confidence: 0.95,
        latency_ms: Math.max(0, this.now() - ts),
        bookmarked: false,
        created_at: this.now(),
      });
      this.bus.emit({ type: 'whisper', meeting_id: canonicalId, whisper: savedWhisper });
      this.mirrorWhisper(savedWhisper);

      return {
        ok: true,
        meeting_id: canonicalId,
        session_key: sessionKey,
        session: this.db.getSession(sessionKey),
        answer: answerText,
        whisper: savedWhisper,
      };
    }

    if (req.action === 'end_now') {
      const closeoutTurnId = `mtg_close_${canonicalId}_${ts}`;
      const emitCloseoutTrace = (
        kind: 'turn_start' | 'reasoning_delta' | 'turn_end',
        title: string,
        content?: string,
        durationMs?: number,
      ) => {
        const saved = this.db.appendTraceEvent({
          turn_id: closeoutTurnId,
          session_key: sessionKey,
          kind,
          title,
          content,
          duration_ms: durationMs ?? null,
          created_at: this.now(),
        });
        this.bus.emit({ type: 'trace.event', event: saved });
      };
      emitCloseoutTrace('turn_start', '正在停止收音并整理本场会议纪要…');
      await this.meetingRunner.stopEar(canonicalId, 10_000).catch(() => {});
      this.db.endMeeting(canonicalId, ts);
      emitCloseoutTrace('reasoning_delta', '提炼决议与待办', '正在汇总逐字稿、会中参谋笔记与行动待办…');
      const digestRes = await this.meetingRunner.generatePostMeetingDigest(canonicalId, {
        title: req.title,
        chatId: req.chat_id,
      });
      const fallbackDigest: MeetingDigestOutput = digestRes.digest ?? {
        title: req.title || this.db.getMeeting(canonicalId)?.cal_event || canonicalId,
        summary: '会议已手动结束（本次无足够逐字稿，可稍等飞书妙记自动校正）。',
        decisions: [],
        action_items: [],
        open_questions: [],
        group_message_draft: '',
      };
      const summaryMsg = await this.syncMeetingCloseout(canonicalId, fallbackDigest, {
        chatId: req.chat_id,
      });
      emitCloseoutTrace(
        'turn_end',
        `会议纪要收口完成 · ${fallbackDigest.decisions.length} 项决议 / ${fallbackDigest.action_items.length} 项待办`,
        undefined,
        Math.max(0, this.now() - ts),
      );
      return {
        ok: true,
        meeting_id: canonicalId,
        session_key: sessionKey,
        session: this.db.getSession(sessionKey),
        paused: false,
        ear_running: false,
        summary_message: summaryMsg,
      };
    }

    return {
      ok: false,
      meeting_id: canonicalId,
      session_key: sessionKey,
      session: this.db.getSession(sessionKey),
      error: `Unsupported meeting action: ${String(req.action)}`,
    };
  }
}
