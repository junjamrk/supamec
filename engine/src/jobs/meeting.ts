import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  TranscriptEntry,
  TriggersConfig,
  WhisperEntry,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import { isWatchNudgeWhisper } from '../notify.js';
import type { CalendarMeetingEvent } from '../sensors/clock.js';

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

export interface EarProcessHandle {
  pid?: number;
  kill(signal?: NodeJS.Signals): void;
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
  upsertMeeting?(meeting: MeetingRecord): void;
  getMeeting?(meetingId: string): MeetingRecord | null;
  recordWhisper?(whisper: WhisperEntry): void;
  getTranscripts?(meetingId: string): TranscriptEntry[];
  getBookmarkedWhispers?(meetingId: string): WhisperEntry[];
  matchServicesByKeywords?(text: string): ServiceConfig[];
  fetchPriorActionItems?(meetingTitle: string): Promise<string[]>;
  fetchRelatedDocs?(docUrls: string[]): Promise<string[]>;
  fetchRelatedMeego?(meetingTitle: string): Promise<string[]>;
  fetchOfficialMinutes?(minutesToken: string): Promise<string | null>;
  spawnEar?(args: {
    meetingId: string;
    meetingDir: string;
    contextPath: string;
    engineUrl: string;
  }): EarProcessHandle | null;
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

/**
 * Conservative mixed CJK + ASCII token estimator for enforcing the `<= 3k` token context.md cap.
 */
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
      // Binary-search prefix of this line if nothing kept yet or room remains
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
  private readonly meetingMeta = new Map<string, CalendarMeetingEvent>();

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
   * T-10 Pre-meeting preload (§9):
   * 1. Generates `<= 3k` token `context.md`
   * 2. Pushes ignorable pre-meeting card (`<= 4` lines)
   * 3. Spawns & tracks `spy-ear` child process
   */
  async preloadMeeting(meeting: CalendarMeetingEvent): Promise<{
    meetingDir: string;
    contextPath: string;
    contextTokens: number;
    card: Card;
    earStarted: boolean;
  }> {
    this.meetingMeta.set(meeting.id, meeting);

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
    });

    const earStarted = this.startEar(meeting.id, meetingDir, contextPath);

    // Ignorable pre-meeting card (strictly <= 4 lines!)
    const card = this.ports.upsertCard({
      thread_key: `meeting:${meeting.id}:preload`,
      type: 'report',
      channel: 'digest',
      lines: [
        `【会前预载·${truncate(meeting.title, 16)}】上下文包已就绪（${contextTokens} tokens）`,
        `已做：汇总日程、文档(${docs.length})、Meego(${meegoItems.length})、上次待办(${priorItems.length})`,
        earStarted ? '监听：spy-ear 双轨私密听会已就绪（HUD 对共享屏幕不可见）' : '监听：等待手动启动 spy-ear',
        '因为：会前 10 分钟预载（可直接忽略）',
      ],
      buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
      detail: {
        scenario: 's4_meeting',
        meeting_id: meeting.id,
        chat_id: meeting.chat_id,
      },
    });

    return { meetingDir, contextPath, contextTokens, card, earStarted };
  }

  private startEar(meetingId: string, meetingDir: string, contextPath: string): boolean {
    if (this.earProcesses.has(meetingId)) return true;

    if (this.ports.spawnEar) {
      const handle = this.ports.spawnEar({
        meetingId,
        meetingDir,
        contextPath,
        engineUrl: this.engineUrl,
      });
      if (handle) {
        this.earProcesses.set(meetingId, handle);
        return true;
      }
      return false;
    }

    if (!existsSync(this.earScriptPath)) return false;

    const child: ChildProcess = spawn(
      'python3',
      [
        this.earScriptPath,
        '--meeting-id',
        meetingId,
        '--meeting-dir',
        meetingDir,
        '--context',
        contextPath,
        '--engine-url',
        this.engineUrl,
      ],
      { stdio: 'ignore' },
    );

    child.on('exit', () => {
      this.earProcesses.delete(meetingId);
    });

    this.earProcesses.set(meetingId, {
      pid: child.pid,
      kill: (sig = 'SIGTERM') => {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      },
    });
    return true;
  }

  stopEar(meetingId: string): boolean {
    const handle = this.earProcesses.get(meetingId);
    if (!handle) return false;
    try {
      handle.kill('SIGTERM');
    } catch {
      // ignore
    }
    this.earProcesses.delete(meetingId);
    return true;
  }

  isEarRunning(meetingId: string): boolean {
    return this.earProcesses.has(meetingId);
  }

  /**
   * Handles incoming whisper from `spy-ear`:
   * Records it, and ONLY sends a Watch nudge via Feishu bot if it is a `🎯` (`mentioned`) whisper!
   */
  async onWhisper(whisper: WhisperEntry): Promise<{ watchNudgeSent: boolean }> {
    this.ports.recordWhisper?.(whisper);

    if (isWatchNudgeWhisper(whisper)) {
      const sent = await this.notifier.sendWatchNudge(`${whisper.icon} ${whisper.text}`);
      return { watchNudgeSent: sent };
    }

    return { watchNudgeSent: false };
  }

  /**
   * Post-meeting digest (`<= 60s` target) and Minutes reconciliation (in-place upgrade on `meeting:<id>`).
   */
  async generatePostMeetingDigest(
    meetingId: string,
    opts: {
      title?: string;
      chatId?: string;
      minutesText?: string;
      minutesToken?: string;
      reconciledFromMinutes?: boolean;
    } = {},
  ): Promise<{ card: Card; digest: MeetingDigestOutput }> {
    // Cleanly stop spy-ear when meeting ends
    this.stopEar(meetingId);

    const meetingRec = this.ports.getMeeting?.(meetingId) ?? null;
    const meta = this.meetingMeta.get(meetingId);
    const meetingDir =
      meetingRec?.dir ?? join(this.meetingsDir, meetingId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    const title = opts.title ?? meta?.title ?? meetingRec?.cal_event ?? `会议 ${meetingId}`;
    const chatId = opts.chatId ?? meta?.chat_id ?? '';

    const contextPath = join(meetingDir, 'context.md');
    const contextText = existsSync(contextPath) ? readFileSync(contextPath, 'utf8') : '';

    // Load transcripts from ports or transcript.jsonl
    let transcripts: TranscriptEntry[] = this.ports.getTranscripts?.(meetingId) ?? [];
    if (transcripts.length === 0) {
      const jsonlPath = join(meetingDir, 'transcript.jsonl');
      if (existsSync(jsonlPath)) {
        transcripts = readFileSync(jsonlPath, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l) as TranscriptEntry;
            } catch {
              return null;
            }
          })
          .filter((x): x is TranscriptEntry => x !== null);
      }
    }

    const bookmarkedWhispers = this.ports.getBookmarkedWhispers?.(meetingId) ?? [];

    const promptPath = join(this.promptsDir, 'meeting-digest.md');
    const schemaPath = join(this.schemasDir, 'meeting-digest.json');
    const template = existsSync(promptPath)
      ? readFileSync(promptPath, 'utf8')
      : 'Summarize the meeting decisions, action items (flagging missing owners), and open questions.';

    const prompt = [
      template,
      '',
      `## Meeting: ${title} (${meetingId})`,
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
      prompt,
      outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
      model: this.triggers.codex?.model,
      stallTimeoutMs: 60_000,
    });

    const digest: MeetingDigestOutput = res.output ?? {
      title,
      summary: truncate(`${title} 纪要已生成`, 24),
      decisions: [],
      action_items: [],
      open_questions: bookmarkedWhispers.map((w) => w.text),
      group_message_draft: `【${title} 纪要】\n待追问：\n${bookmarkedWhispers.map((w) => `- ${w.text}`).join('\n') || '无'}`,
    };

    const missingOwners = digest.action_items.filter((a) => a.missing_owner || !a.owner.trim());
    const missingOwnerTag =
      missingOwners.length > 0 ? `（⚠️ ${missingOwners.length} 项缺 Owner）` : '';

    const todoOps: ExecutionOp[] = digest.action_items.map((item) => ({
      op: 'todo.create',
      grant_kind: 'todo.create',
      target: meetingId,
      params: {
        title: item.task,
        owner: item.owner || '待指定',
        due: item.ddl || '',
        missing_owner: item.missing_owner || !item.owner.trim(),
        meeting_id: meetingId,
      },
    }));

    const reconciledTag = opts.reconciledFromMinutes ? '（已用飞书妙记校正）' : '';
    const threadKey = `meeting:${meetingId}`;

    const evidenceItems = [
      `决定 ${digest.decisions.length} 项`,
      `待办 ${digest.action_items.length} 项${missingOwnerTag}`,
      `未决 ${digest.open_questions.length} 项`,
      ...(opts.reconciledFromMinutes ? ['已用飞书妙记校正'] : []),
    ];

    const card = this.ports.upsertCard({
      thread_key: threadKey,
      type: 'ready',
      channel: 'decide',
      lines: [
        `【会后纪要·${truncate(digest.title, 14)}】${truncate(digest.summary, 18)}${reconciledTag}`,
        `证据：${evidenceItems.join(' · ')}`,
        missingOwners.length > 0
          ? `缺 Owner：${truncate(missingOwners.map((m) => m.task).join('；'), 58)}`
          : `已做：整理逐字稿与 ${bookmarkedWhispers.length} 条 ⌥⌘J 标记`,
        `草稿：${truncate(digest.group_message_draft, 64)}`,
        `因为：${opts.reconciledFromMinutes ? '飞书妙记已生成，原地校正纪要卡' : '散会 60 秒内自动汇总纪要'}`,
      ],
      buttons: [
        {
          id: 'send_minutes',
          label: '发会议群纪要（草稿）',
          primary: true,
          ops: [
            {
              op: 'feishu.send',
              target: chatId || meetingId,
              params: {
                chat_id: chatId || meetingId,
                text: digest.group_message_draft,
              },
            },
          ],
        },
        {
          id: 'create_todos',
          label: '建待办',
          ops:
            todoOps.length > 0
              ? todoOps
              : [
                  {
                    op: 'todo.create',
                    grant_kind: 'todo.create',
                    target: meetingId,
                    params: { title: `${digest.title} 后续跟进`, meeting_id: meetingId },
                  },
                ],
        },
        { id: 'archive', label: '仅存档', action: 'dismiss' },
      ],
      links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
      codex_thread: res.threadId,
      detail: {
        scenario: 's4_meeting',
        meeting_id: meetingId,
        chat_id: chatId || undefined,
        draft: digest.group_message_draft,
        original_draft: digest.group_message_draft,
        evidence: [
          ...digest.decisions.map((d) => `决定：${d}`),
          ...digest.action_items.map(
            (a) => `待办：${a.task} [Owner:${a.owner || '缺失 ⚠️'} DDL:${a.ddl || '待定'}]`,
          ),
          ...digest.open_questions.map((q) => `未决：${q}`),
        ],
      },
    });

    if (meetingRec) {
      this.ports.upsertMeeting?.({
        ...meetingRec,
        ended_at: meetingRec.ended_at ?? this.now(),
      });
    }

    return { card, digest };
  }

  /**
   * Reconciles and upgrades the EXISTING `meeting:<id>` card in-place when
   * `minutes.minute.generated_v1` arrives.
   */
  async reconcileWithMinutes(
    meetingId: string,
    minutesToken: string,
    providedMinutesText?: string,
  ): Promise<{ card: Card; digest: MeetingDigestOutput }> {
    let minutesText = providedMinutesText ?? '';
    if (!minutesText && this.ports.fetchOfficialMinutes) {
      minutesText = (await this.ports.fetchOfficialMinutes(minutesToken)) ?? '';
    }
    if (!minutesText && this.cmd && minutesToken) {
      const res = await this.cmd
        .run('lark-cli', ['minutes', '+get', '--minute-token', minutesToken, '--json'], { timeoutMs: 20_000 })
        .catch(() => null);
      if (res && res.code === 0) {
        minutesText = res.stdout;
      }
    }

    return this.generatePostMeetingDigest(meetingId, {
      minutesText: minutesText || `(minutes_token=${minutesToken})`,
      minutesToken,
      reconciledFromMinutes: true,
    });
  }
}
