import { join } from 'node:path';
import type {
  Card,
  CardButton,
  CardChannel,
  CardType,
  CommandRunner,
  TriggersConfig,
  WaitRecord,
} from '../types.js';
import { extractLarkItems, toTimestampMs } from './feishu.js';
import { parseMeegoContextOutput } from '../jobs/fix.js';
import {
  isRoutineDueAt,
  synthesizeStyleRulesFromDiffs,
  type RoutineSpec,
} from '../memory.js';

export interface CalendarMeetingEvent {
  id: string;
  cal_event_id?: string;
  vc_meeting_id?: string;
  title: string;
  start_time: number;
  end_time?: number;
  description?: string;
  doc_urls?: string[];
  attendees?: string[];
  chat_id?: string;
}

export interface StyleDiffSummary {
  count: number;
  samples: Array<{ original: string; edited: string }>;
}

export interface ClockCardUpsertInput {
  thread_key: string;
  job_id?: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links?: Record<string, string>;
  codex_thread?: string | null;
  detail?: Card['detail'];
}

export interface MeegoStatusResult {
  status: string;
  closed?: boolean;
  assigneeChanged?: boolean;
  assignee?: string;
  unavailable?: boolean;
  reason?: string;
}

export interface ClockSensorPorts {
  getCursor(source: string): string | null;
  setCursor(source: string, cursor: string, updatedAt?: number): void;
  listWaits(): WaitRecord[];
  /** R4-13: Returns true iff a queued/running continuation exists for `(waitJobId, afterMsgId)` (e.g. during retry backoff). */
  hasQueuedWaitContinuation?(waitJobId: string, afterMsgId: string): boolean;
  updateWaitNudged(jobId: string, nextDeadline: number): void;
  deleteWait(jobId: string): void;
  getCardByJobId(jobId: string): Card | null;
  upsertCard(input: ClockCardUpsertInput): Card;
  collapseCard(threadKey: string, reason: string): void;
  markJobState?(jobId: string, state: 'reported' | 'cancelled' | 'done'): void;
  listOpenMeegoCards?(): Card[];
  getPendingStyleDiffs?(dayKey: string): StyleDiffSummary | null;
  synthesizeStyleRules?(samples: Array<{ original: string; edited: string }>): Promise<string[]> | string[];
  formatEveningLedger?(dayKey: string): string;
  onMeetingPreload?(meeting: CalendarMeetingEvent): Promise<void> | void;
  onDigestSlot?(slot: '09:30' | '13:30' | '18:00', dayKey: string): Promise<void> | void;
  onStyleProposal?(proposal: {
    dayKey: string;
    count: number;
    rules: string[];
    ruleText: string;
  }): Promise<void> | void;
  listRoutines?(): RoutineSpec[];
  onRoutineDue?(routine: RoutineSpec, slotKey: string): Promise<void> | void;
  fetchUpcomingMeetings?(nowMs: number, windowMin: number): Promise<CalendarMeetingEvent[]>;
  fetchMeegoStatus?(url: string, expectedAssignee?: string): Promise<MeegoStatusResult | null>;
}

export interface ClockSensorOptions {
  triggers: TriggersConfig;
  ports: ClockSensorPorts;
  cmd?: CommandRunner;
  vendorDir?: string;
  larkCliBin?: string;
  now?: () => number;
}

export interface ClockTickSummary {
  preloadedMeetings: string[];
  digestSlotsFired: Array<'09:30' | '13:30' | '18:00'>;
  meegoCollapsed: string[];
  waitsNudged: string[];
  waitsEscalatedToReport: string[];
  styleProposalCreated: boolean;
}

interface WorkdayHours {
  startMin: number;
  endMin: number;
}

export function parseWorkdayWindow(windowStr: string): WorkdayHours {
  const m = windowStr.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) {
    return { startMin: 9 * 60, endMin: 21 * 60 };
  }
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) {
    return { startMin: 9 * 60, endMin: 21 * 60 };
  }
  return { startMin, endMin };
}

function isWeekday(d: Date): boolean {
  const day = d.getDay();
  return day >= 1 && day <= 5;
}

export function addWorkHours(
  startMs: number,
  workHours: number,
  workdayWindow = '09:00-21:00',
): number {
  const { startMin, endMin } = parseWorkdayWindow(workdayWindow);
  let remainingMs = Math.max(0, Math.round(workHours * 3_600_000));
  const cursor = new Date(startMs);

  let guard = 0;
  while (remainingMs > 0 && guard < 400) {
    guard++;
    if (!isWeekday(cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(Math.floor(startMin / 60), startMin % 60, 0, 0);
      continue;
    }

    const curMin = cursor.getHours() * 60 + cursor.getMinutes();
    if (curMin < startMin) {
      cursor.setHours(Math.floor(startMin / 60), startMin % 60, 0, 0);
      continue;
    }
    if (curMin >= endMin) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(Math.floor(startMin / 60), startMin % 60, 0, 0);
      continue;
    }

    const windowEnd = new Date(cursor.getTime());
    windowEnd.setHours(Math.floor(endMin / 60), endMin % 60, 0, 0);
    const availableMs = windowEnd.getTime() - cursor.getTime();
    if (remainingMs <= availableMs) {
      return cursor.getTime() + remainingMs;
    }
    remainingMs -= availableMs;
    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(Math.floor(startMin / 60), startMin % 60, 0, 0);
  }

  return cursor.getTime();
}

export function formatDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const DIGEST_SLOTS: Array<{ label: '09:30' | '13:30' | '18:00'; minuteOfDay: number }> = [
  { label: '09:30', minuteOfDay: 9 * 60 + 30 },
  { label: '13:30', minuteOfDay: 13 * 60 + 30 },
  { label: '18:00', minuteOfDay: 18 * 60 },
];

export class ClockSensor {
  private readonly triggers: TriggersConfig;
  private readonly ports: ClockSensorPorts;
  private readonly cmd?: CommandRunner;
  private readonly vendorDir: string;
  private readonly larkCliBin: string;
  private readonly now: () => number;

  constructor(opts: ClockSensorOptions) {
    this.triggers = opts.triggers;
    this.ports = opts.ports;
    this.cmd = opts.cmd;
    this.vendorDir = opts.vendorDir ?? join(process.cwd(), 'vendor', 'integrations');
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.now = opts.now ?? (() => Date.now());
  }

  async tick(): Promise<ClockTickSummary> {
    const nowMs = this.now();
    const summary: ClockTickSummary = {
      preloadedMeetings: [],
      digestSlotsFired: [],
      meegoCollapsed: [],
      waitsNudged: [],
      waitsEscalatedToReport: [],
      styleProposalCreated: false,
    };

    await this.checkPreMeeting(nowMs, summary);
    await this.checkDigestSlots(nowMs, summary);
    await this.checkCustomRoutines(nowMs);
    await this.reconcileInflightMeego(nowMs, summary);
    this.sweepTimedOutWaits(nowMs, summary);

    return summary;
  }

  private async checkCustomRoutines(nowMs: number): Promise<void> {
    if (!this.ports.listRoutines || !this.ports.onRoutineDue) return;
    const routines = this.ports.listRoutines();
    for (const r of routines) {
      if (!r.enabled) continue;
      const check = isRoutineDueAt(r.schedule, nowMs);
      if (!check.due || !check.slotKey) continue;
      const cursorKey = `clock:routine:${r.id}:${check.slotKey}`;
      if (this.ports.getCursor(cursorKey)) continue;
      this.ports.setCursor(cursorKey, String(nowMs), nowMs);
      try {
        await this.ports.onRoutineDue(r, check.slotKey);
      } catch {
        // Best-effort custom routine execution
      }
    }
  }

  private async checkPreMeeting(nowMs: number, summary: ClockTickSummary): Promise<void> {
    if (!this.ports.onMeetingPreload) return;
    const windowMin = this.triggers.meeting.preload_min;
    const events = await this.getUpcomingMeetings(nowMs, windowMin);

    for (const ev of events) {
      const diffMin = (ev.start_time - nowMs) / 60_000;
      if (diffMin < -2 || diffMin > windowMin) continue;

      const cursorKey = `clock:preload:${ev.id}`;
      if (this.ports.getCursor(cursorKey)) continue;

      try {
        await this.ports.onMeetingPreload(ev);
        this.ports.setCursor(cursorKey, String(nowMs), nowMs);
        summary.preloadedMeetings.push(ev.id);
      } catch {
        // R27 P1-12: Leave preload cursor unset when `onMeetingPreload` throws so the next tick
        // within the preload window retries instead of permanently dropping the meeting preload!
      }
    }
  }

  /**
   * P1-13: Uses verified `lark-cli calendar +agenda --as user --start <ISO8601> --end <ISO8601> --json`.
   */
  private async getUpcomingMeetings(
    nowMs: number,
    windowMin: number,
  ): Promise<CalendarMeetingEvent[]> {
    if (this.ports.fetchUpcomingMeetings) {
      return this.ports.fetchUpcomingMeetings(nowMs, windowMin);
    }
    if (!this.cmd) return [];

    try {
      const startIso = new Date(nowMs - 2 * 60_000).toISOString();
      const endIso = new Date(nowMs + (windowMin + 5) * 60_000).toISOString();
      const args = [
        'calendar',
        '+agenda',
        '--as',
        'user',
        '--start',
        startIso,
        '--end',
        endIso,
        '--json',
      ];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 20_000 });
      if (res.code !== 0 || !res.stdout.trim()) return [];
      const parsed: unknown = JSON.parse(res.stdout);
      const rawList = extractLarkItems(parsed);

      const out: CalendarMeetingEvent[] = [];
      for (const r of rawList) {
        const calEventId = String(r.event_id ?? r.id ?? '').trim();
        const title = String(r.summary ?? r.title ?? '会议').trim();
        const startObj = r.start_time as Record<string, unknown> | undefined;
        const endObj = r.end_time as Record<string, unknown> | undefined;
        const rawStart = startObj?.timestamp ?? startObj?.date ?? r.start_time ?? r.start;
        const rawEnd = endObj?.timestamp ?? endObj?.date ?? r.end_time ?? r.end;
        const startMs = toTimestampMs(rawStart);
        const endMs = rawEnd ? toTimestampMs(rawEnd) : undefined;
        if (!calEventId || !startMs) continue;

        const vchat = r.vchat as Record<string, unknown> | undefined;
        const vcMeetingId =
          typeof r.vc_meeting_id === 'string'
            ? r.vc_meeting_id
            : typeof vchat?.meeting_id === 'string'
              ? vchat.meeting_id
              : undefined;

        const rawChat =
          typeof r.chat_id === 'string'
            ? r.chat_id
            : typeof r.meeting_chat_id === 'string'
              ? r.meeting_chat_id
              : undefined;
        const chatId = rawChat && /^oc_/.test(rawChat) ? rawChat : undefined;

        const attendees = Array.isArray(r.attendees)
          ? r.attendees
              .map((a) =>
                typeof a === 'string'
                  ? a
                  : a && typeof a === 'object'
                    ? String((a as Record<string, unknown>).display_name ?? (a as Record<string, unknown>).name ?? '')
                    : '',
              )
              .filter(Boolean)
          : undefined;

        out.push({
          id: calEventId,
          cal_event_id: calEventId,
          vc_meeting_id: vcMeetingId,
          title,
          start_time: startMs,
          end_time: endMs && endMs > 0 ? endMs : undefined,
          description: typeof r.description === 'string' ? r.description : undefined,
          chat_id: chatId,
          attendees,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async checkDigestSlots(nowMs: number, summary: ClockTickSummary): Promise<void> {
    const d = new Date(nowMs);
    const dayKey = formatDayKey(nowMs);
    const curMin = d.getHours() * 60 + d.getMinutes();

    for (const slot of DIGEST_SLOTS) {
      if (curMin < slot.minuteOfDay || curMin >= slot.minuteOfDay + 60) continue;

      const cursorKey = `clock:digest:${dayKey}:${slot.label}`;
      if (this.ports.getCursor(cursorKey)) continue;

      this.ports.setCursor(cursorKey, String(nowMs), nowMs);
      summary.digestSlotsFired.push(slot.label);

      if (this.ports.onDigestSlot) {
        await this.ports.onDigestSlot(slot.label, dayKey);
      }

      if (slot.label === '18:00') {
        await this.emitEveningLedgerAndStyleProposal(dayKey, summary);
      }
    }
  }

  private async emitEveningLedgerAndStyleProposal(dayKey: string, summary: ClockTickSummary): Promise<void> {
    const ledgerLine = this.ports.formatEveningLedger
      ? this.ports.formatEveningLedger(dayKey)
      : '打断 0｜待决 0（已处理 0）｜静默搞定 0｜自动撤销 0｜自动执行 0｜采纳率 100%';

    this.ports.upsertCard({
      thread_key: `ledger:${dayKey}`,
      type: 'report',
      channel: 'digest',
      lines: [
        `【晚间注意力账本·${dayKey}】今日工作汇总`,
        ledgerLine,
        '因为：每日 18:00 例行注意力复盘',
      ],
      buttons: [{ id: 'dismiss', label: '知道了', primary: true, action: 'dismiss' }],
      detail: { policy_key: 'clock:evening_ledger' },
    });

    const diffs = this.ports.getPendingStyleDiffs?.(dayKey);
    if (diffs && diffs.count > 0 && diffs.samples.length > 0) {
      let distilledRules: string[] = [];
      try {
        if (this.ports.synthesizeStyleRules) {
          distilledRules = (await this.ports.synthesizeStyleRules(diffs.samples)) ?? [];
        }
      } catch {
        distilledRules = [];
      }
      if (distilledRules.length === 0) {
        distilledRules = synthesizeStyleRulesFromDiffs(diffs.samples);
      }
      const finalRules = distilledRules.slice(0, 3);
      const primaryRule = finalRules[0] ?? '回复保持简洁直接、结论先行';
      const ruleText = finalRules.join('；');
      this.ports.upsertCard({
        thread_key: `style:${dayKey}`,
        type: 'ready',
        channel: 'digest',
        lines: [
          `【回复风格记忆·${dayKey}】今日修改了 ${diffs.count} 条草稿`,
          `提炼规则（${finalRules.length} 条）：${primaryRule.slice(0, 68)}`,
          finalRules.length > 1
            ? `补充：${finalRules.slice(1).join('；').slice(0, 72)}`
            : `已做：汇总今日全部 ${diffs.count} 份改稿差异提炼表达规则`,
          '因为：持续贴合你的飞书表达习惯（批准后写入 SOUL.md）',
        ],
        buttons: [
          {
            id: 'apply_style',
            label: '写入 SOUL.md',
            primary: true,
            ops: [
              {
                op: 'memory.apply_style',
                params: {
                  rule: ruleText,
                  rules: finalRules,
                  target_file: 'SOUL.md',
                  day: dayKey,
                },
              },
            ],
          },
          { id: 'dismiss', label: '跳过', action: 'dismiss' },
        ],
        detail: {
          draft: finalRules.map((r) => `- ${r}`).join('\n'),
          evidence: finalRules,
          policy_key: 'memory:style_proposal',
        },
      });
      await this.ports.onStyleProposal?.({
        dayKey,
        count: diffs.count,
        rules: finalRules,
        ruleText,
      });
      summary.styleProposalCreated = true;
    }
  }

  /**
   * P1-07: Reconciles open Meego cards using the shared `parseMeegoContextOutput` decoder,
   * checking BOTH closed/resolved status AND assignee reassignment.
   */
  private async reconcileInflightMeego(nowMs: number, summary: ClockTickSummary): Promise<void> {
    if (!this.ports.listOpenMeegoCards) return;

    const intervalMs = this.triggers.meego.reconcile_min * 60_000;
    const cursorKey = 'clock:meego_reconcile';
    const lastRun = Number(this.ports.getCursor(cursorKey) ?? '0');
    if (nowMs - lastRun < intervalMs) return;

    this.ports.setCursor(cursorKey, String(nowMs), nowMs);

    const openCards = this.ports.listOpenMeegoCards();
    for (const card of openCards) {
      const url = card.detail.meego_url;
      if (!url) continue;
      const expectedAssignee =
        card.detail.freshness?.expected_assignee ??
        this.triggers.meego.user_key ??
        this.triggers.meego.requester_email;
      const status = await this.queryMeegoStatus(url, expectedAssignee);
      if (!status || status.unavailable) continue;

      if (status.closed || status.assigneeChanged) {
        const reason = status.closed
          ? `Meego 工单已关闭（${status.status}）`
          : `Meego 工单已转派给他人${status.assignee ? `（${status.assignee}）` : ''}`;
        this.ports.collapseCard(card.thread_key, reason);
        if (card.job_id) {
          this.ports.markJobState?.(card.job_id, 'cancelled');
        }
        summary.meegoCollapsed.push(card.thread_key);
      }
    }
  }

  private async queryMeegoStatus(
    url: string,
    expectedAssignee?: string,
  ): Promise<MeegoStatusResult | null> {
    if (this.ports.fetchMeegoStatus) {
      return this.ports.fetchMeegoStatus(url, expectedAssignee);
    }
    if (!this.cmd) return null;

    const script = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
    const args = [script, '--url', url];
    if (this.triggers.meego.user_key) {
      args.push('--user-key', this.triggers.meego.user_key);
    }
    if (this.triggers.meego.requester_email) {
      args.push('--requester-email', this.triggers.meego.requester_email);
    }
    if (this.triggers.meego.allow_local_caller === true) {
      args.push('--allow-local-caller');
    }

    const res = await this.cmd.run('python3', args, { timeoutMs: 30_000 });
    if (res.code !== 0 || !res.stdout.trim()) {
      return { status: '', unavailable: true, reason: res.stderr.trim() || 'meego_fetch_failed' };
    }

    const parsed = parseMeegoContextOutput(res.stdout);
    if (!parsed.ok || parsed.unavailable) {
      return { status: '', unavailable: true, reason: parsed.reason ?? 'meego_context_invalid' };
    }

    const assignees = (parsed.assignees ?? []).map((a) => a.toLowerCase());
    if (!parsed.status && assignees.length === 0) {
      return { status: '', unavailable: true, reason: 'meego_missing_status_and_assignee' };
    }

    let assigneeChanged = false;
    if (expectedAssignee && assignees.length > 0) {
      const expNorm = expectedAssignee.trim().toLowerCase();
      const expPrefix = expNorm.includes('@') ? expNorm.split('@')[0]! : expNorm;
      assigneeChanged = !assignees.some((a) => a === expNorm || a === expPrefix);
    }

    return {
      status: parsed.status ?? '',
      closed: Boolean(parsed.closed),
      assigneeChanged,
      assignee: parsed.assignee,
    };
  }

  private sweepTimedOutWaits(nowMs: number, summary: ClockTickSummary): void {
    const waits = this.ports.listWaits();
    const timeoutWorkHours = this.triggers.waits.reply_timeout_workhours;
    const workdayWindow = this.triggers.active_hours.workday;

    for (const wait of waits) {
      if (nowMs < wait.deadline) continue;
      // R4-13: NEVER nudge or delete a wait while an active claim OR queued retry continuation owns it!
      if (wait.claim_job_id || this.ports.hasQueuedWaitContinuation?.(wait.job_id, wait.after_msg_id)) {
        continue;
      }

      const card = this.ports.getCardByJobId(wait.job_id);
      const threadKey = card?.thread_key ?? `wait:${wait.job_id}`;
      const originalHeadline = card?.lines[0] ?? `【等待回复·${wait.job_id}】对方暂未回复`;

      if (wait.nudged === 0 && this.triggers.waits.nudge_once) {
        const nudgeDraft = card?.detail.draft
          ? `麻烦确认一下刚才的问题哈～（${card.detail.draft.slice(0, 40)}）`
          : '麻烦有空帮忙确认一下上面的问题哈～';

        const nextDeadline = addWorkHours(nowMs, timeoutWorkHours, workdayWindow);
        this.ports.updateWaitNudged(wait.job_id, nextDeadline);

        this.ports.upsertCard({
          thread_key: threadKey,
          job_id: wait.job_id,
          type: 'ask',
          channel: 'digest',
          lines: [
            originalHeadline,
            `证据：已等待 ${timeoutWorkHours} 个工作小时仍未收到回复`,
            `已拟好催促草稿：${nudgeDraft}`,
            '因为：等待对方回复超时，降级至 Digest',
          ],
          buttons: [
            {
              id: 'nudge',
              label: '催一下（已拟好）',
              primary: true,
              ops: [
                {
                  op: 'feishu.send',
                  target: wait.chat_id,
                  params: { chat_id: wait.chat_id, text: nudgeDraft },
                },
              ],
            },
            { id: 'take_over', label: '我来', action: 'dismiss' },
          ],
          codex_thread: card?.codex_thread ?? null,
          detail: {
            ...(card?.detail ?? {}),
            chat_id: wait.chat_id,
            draft: nudgeDraft,
            original_draft: nudgeDraft,
          },
        });

        summary.waitsNudged.push(wait.job_id);
      } else {
        this.ports.deleteWait(wait.job_id);
        this.ports.markJobState?.(wait.job_id, 'reported');

        this.ports.upsertCard({
          thread_key: threadKey,
          job_id: wait.job_id,
          type: 'report',
          channel: 'decide',
          lines: [
            `🧾 ${originalHeadline.replace(/^🧾\s*/, '')}`,
            `证据：催促后又等待 ${timeoutWorkHours} 个工作小时仍无回复`,
            '已做：已发送追问并触发一次超时提醒，停止自动等待',
            '最小诉求：请确认是否转派或线下同步',
            '因为：二次等待超时，转为 Report 交给人处理',
          ],
          buttons: [
            { id: 'take_over', label: '我来', primary: true, action: 'handoff_terminal' },
            { id: 'close', label: '关闭', action: 'dismiss' },
          ],
          codex_thread: card?.codex_thread ?? null,
          detail: {
            ...(card?.detail ?? {}),
            chat_id: wait.chat_id,
            minimal_ask: '对方两次超时未回复，请决定是否转派或线下联系',
          },
        });

        summary.waitsEscalatedToReport.push(wait.job_id);
      }
    }
  }
}
