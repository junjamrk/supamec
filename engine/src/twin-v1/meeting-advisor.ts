import { randomUUID } from 'node:crypto';
import type { OpenLoopEngine } from '../brain/loops.js';
import type { BrainReader, UsedMemoryItem } from '../brain/reader.js';
import type { BrainStore } from '../brain/store.js';
import type { RoleRouter } from '../providers/role-router.js';
import type { CluesEngineV1 } from './clues-engine.js';
import type { ChiefStreamMessageV1, ClueRecordV1 } from './types.js';

export type MeetingStageV1 = 'upcoming' | 'live' | 'ended';

export interface MeetingActionItemInputV1 {
  assignee: 'self' | 'peer';
  counterpartyName?: string;
  counterpartyOpenId?: string;
  summary: string;
  dueAt?: number | null;
  targetSessionKey?: string;
  targetSessionTitle?: string;
  followUpDraft?: string;
}

export interface MeetingHudHintV1 {
  id: string;
  speakerName: string;
  triggerText: string;
  whisperHint: string;
  usedMemories: UsedMemoryItem[];
  createdAt: number;
}

export interface MeetingRecordV1 {
  id: string;
  title: string;
  stage: MeetingStageV1;
  scheduledStartAt: number;
  attendees: Array<{ openId?: string; name: string }>;
  preBriefingText?: string;
  transcriptLines: Array<{ speaker: string; text: string; at: number }>;
  hudHints: MeetingHudHintV1[];
  postSummary?: string;
  createdLoopIds: string[];
  createdFollowUpClueIds: string[];
  updatedAt: number;
}

/**
 * M3 Resident Meeting Advisor (`🎙 会议参谋` — Blueprint §3.3 & §4.2):
 *
 * - `upcoming`: Prepares pre-meeting briefing with attendee profiles, past decisions & open commitments.
 * - `live`: Tracks real-time transcript, pushes silent private HUD hints when user is called or facts
 *   are needed, and signals `isAnyMeetingLive()` so ALL external clue alerts are suppressed until end!
 * - `ended`: Syncs Action Items into `OpenLoopEngine` (`meeting_action` / `i_owe` / `owed_to_me`),
 *   creates follow-up Feishu Clue drafts in target sessions, and triggers the Post-Meeting Briefing.
 */
export class MeetingAdvisorEngineV1 {
  private readonly store: BrainStore;
  private readonly reader: BrainReader;
  private readonly loops: OpenLoopEngine;
  private readonly clues: CluesEngineV1;
  private readonly router?: RoleRouter;
  private readonly onHudHint?: (hint: MeetingHudHintV1, meeting: MeetingRecordV1) => void;
  private readonly onMeetingEnded?: (meeting: MeetingRecordV1) => void;
  private readonly onStateChange?: (reason: string) => void;

  constructor(opts: {
    store: BrainStore;
    reader: BrainReader;
    loops: OpenLoopEngine;
    clues: CluesEngineV1;
    router?: RoleRouter;
    onHudHint?: (hint: MeetingHudHintV1, meeting: MeetingRecordV1) => void;
    onMeetingEnded?: (meeting: MeetingRecordV1) => void;
    onStateChange?: (reason: string) => void;
  }) {
    this.store = opts.store;
    this.reader = opts.reader;
    this.loops = opts.loops;
    this.clues = opts.clues;
    this.router = opts.router;
    this.onHudHint = opts.onHudHint;
    this.onMeetingEnded = opts.onMeetingEnded;
    this.onStateChange = opts.onStateChange;

    this.initSchema();
  }

  private initSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        stage TEXT NOT NULL,
        scheduled_start_at INTEGER NOT NULL,
        attendees_json TEXT NOT NULL DEFAULT '[]',
        pre_briefing_text TEXT,
        transcript_json TEXT NOT NULL DEFAULT '[]',
        hud_hints_json TEXT NOT NULL DEFAULT '[]',
        post_summary TEXT,
        created_loop_ids_json TEXT NOT NULL DEFAULT '[]',
        created_clue_ids_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_meetings_start ON v1_meetings(scheduled_start_at DESC);

      CREATE TABLE IF NOT EXISTS v1_meeting_advisor_messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        via TEXT NOT NULL,
        used_memories_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_meeting_msgs_created ON v1_meeting_advisor_messages(created_at ASC);
    `);
  }

  isAnyMeetingLive(): boolean {
    const row = this.store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM v1_meetings WHERE stage = 'live'`)
      .get() as { cnt: number };
    return Number(row.cnt) > 0;
  }

  upsertUpcomingMeeting(opts: {
    id?: string;
    title: string;
    scheduledStartAt: number;
    attendees: Array<{ openId?: string; name: string }>;
    nowMs?: number;
  }): { meeting: MeetingRecordV1; usedMemories: UsedMemoryItem[] } {
    const now = opts.nowMs ?? Date.now();
    const id = opts.id ?? `mtg_${randomUUID().slice(0, 10)}`;

    // Assemble pre-meeting context across attendees & topic
    const usedMemories: UsedMemoryItem[] = [];
    const commitmentBulletLines: string[] = [];
    const factBulletLines: string[] = [];

    for (const att of opts.attendees) {
      const pack = this.reader.assembleProactivePack({
        senderOpenId: att.openId,
        queryHint: `${opts.title} ${att.name}`,
        nowMs: now,
      });
      for (const m of pack.usedMemories) {
        if (!usedMemories.some((u) => u.id === m.id)) {
          usedMemories.push(m);
          factBulletLines.push(`- ${m.summary}`);
        }
      }
    }

    const openLoops = this.store.listOpenLoops({ statuses: ['open', 'fulfilled_proposed'] });
    for (const loop of openLoops) {
      const matchesAttendee = opts.attendees.some(
        (a) =>
          (a.openId && loop.counterpartyId?.includes(a.openId)) ||
          (loop.counterpartyName && loop.counterpartyName.includes(a.name)),
      );
      if (matchesAttendee || loop.summary.includes(opts.title)) {
        commitmentBulletLines.push(`- [${loop.kind}] ${loop.summary}`);
      }
    }

    const qa = this.store.searchFts(opts.title, { limit: 4, docKinds: ['claim'] });
    for (const c of qa) {
      const line = `- ${c.rawText}`;
      if (!factBulletLines.includes(line)) {
        factBulletLines.push(line);
      }
    }

    const preBriefingText = [
      `会前简报 · 「${opts.title}」`,
      `参会人：${opts.attendees.map((a) => a.name).join('、') || '待定'}`,
      commitmentBulletLines.length > 0
        ? `双方未结承诺：\n${commitmentBulletLines.slice(0, 5).join('\n')}`
        : '双方未结承诺：当前无挂起承诺',
      factBulletLines.length > 0
        ? `相关记忆锚点：\n${factBulletLines.slice(0, 5).join('\n')}`
        : '相关记忆锚点：暂无历史记录',
    ].join('\n');

    const meeting: MeetingRecordV1 = {
      id,
      title: opts.title,
      stage: 'upcoming',
      scheduledStartAt: opts.scheduledStartAt,
      attendees: opts.attendees,
      preBriefingText,
      transcriptLines: [],
      hudHints: [],
      createdLoopIds: [],
      createdFollowUpClueIds: [],
      updatedAt: now,
    };

    this.saveMeeting(meeting);
    this.appendAdvisorMessage({
      role: 'briefing',
      content: preBriefingText,
      via: 'system',
      usedMemories: usedMemories.slice(0, 5),
      createdAt: now,
    });
    this.onStateChange?.('meeting.upcoming_prepared');
    return { meeting, usedMemories };
  }

  startLiveMeeting(meetingId: string, nowMs = Date.now()): MeetingRecordV1 | undefined {
    const meeting = this.getMeeting(meetingId);
    if (!meeting) return undefined;
    meeting.stage = 'live';
    meeting.updatedAt = nowMs;
    this.saveMeeting(meeting);
    this.onStateChange?.('meeting.started');
    return meeting;
  }

  /**
   * Processes a live meeting utterance; if user is called or a factual question appears,
   * emits a silent private Desktop HUD hint (`ear-hud`) without ever speaking externally!
   */
  async ingestLiveUtterance(opts: {
    meetingId: string;
    speakerName: string;
    text: string;
    isCallingUser?: boolean;
    nowMs?: number;
  }): Promise<{ meeting?: MeetingRecordV1; hudHint?: MeetingHudHintV1 }> {
    const now = opts.nowMs ?? Date.now();
    const meeting = this.getMeeting(opts.meetingId);
    if (!meeting) return {};

    if (meeting.stage !== 'live') {
      meeting.stage = 'live';
    }
    meeting.transcriptLines.push({
      speaker: opts.speakerName,
      text: opts.text,
      at: now,
    });

    const needsHud =
      Boolean(opts.isCallingUser) ||
      /(?:@你|你那边|进展|多少|确认|什么时候|为什么|基线|比例)/.test(opts.text);

    let hudHint: MeetingHudHintV1 | undefined;
    if (needsHud) {
      const qa = await this.reader.answerQuestion(opts.text, {
        nowMs: now,
        useLlm: Boolean(this.router),
      });
      const whisperHint = qa.abstained
        ? `被点名提醒（${opts.speakerName}）：本地记忆未查到确切数字/出处，建议当场说明会后核实，切勿口头拍胸脯。`
        : `HUD 参谋提示：${qa.answer}`;

      hudHint = {
        id: `hud_${randomUUID().slice(0, 8)}`,
        speakerName: opts.speakerName,
        triggerText: opts.text,
        whisperHint,
        usedMemories: qa.usedMemories,
        createdAt: now,
      };
      meeting.hudHints.push(hudHint);
      this.onHudHint?.(hudHint, meeting);
    }

    meeting.updatedAt = now;
    this.saveMeeting(meeting);
    this.onStateChange?.('meeting.utterance');
    return { meeting, hudHint };
  }

  /**
   * Ends a live meeting:
   * 1. Stores VC minutes evidence in Brain v1.
   * 2. Converts Action Items into first-class `OpenLoop` ledger entries (`meeting_action` / `i_owe` / `owed_to_me`).
   * 3. Generates follow-up Clue drafts in target Feishu sessions for pending follow-ups.
   * 4. Invokes `onMeetingEnded` so ProactiveBriefingEngine flushes suppressed notifications & posts post-meeting briefing.
   */
  finishMeeting(opts: {
    meetingId: string;
    summary: string;
    actionItems: MeetingActionItemInputV1[];
    nowMs?: number;
  }): {
    meeting?: MeetingRecordV1;
    createdLoopIds: string[];
    createdClues: ClueRecordV1[];
  } {
    const now = opts.nowMs ?? Date.now();
    const meeting = this.getMeeting(opts.meetingId);
    if (!meeting) {
      return { createdLoopIds: [], createdClues: [] };
    }

    const minutesEv = this.store.ingestEvidence({
      sourceKind: 'meeting_transcript',
      externalId: `vc_min_${meeting.id}`,
      channelKey: `meeting:${meeting.id}`,
      authorKind: 'system',
      trustTier: 'internal_trusted',
      content: `会议纪要「${meeting.title}」：${opts.summary}\n待办：${opts.actionItems
        .map((a) => `${a.counterpartyName ?? '本人'}: ${a.summary}`)
        .join('；')}`,
      occurredAt: now,
      groupIntoEpisode: true,
    });
    this.store.recordSourceSync('meeting_transcript', now, meeting.id);

    const createdLoopIds: string[] = [];
    const createdClues: ClueRecordV1[] = [];

    for (const item of opts.actionItems) {
      const loopId = `loop_mtg_${randomUUID().slice(0, 8)}`;
      const loopKind =
        item.assignee === 'self' ? 'meeting_action' : 'owed_to_me';
      this.loops.registerExplicitLoop({
        id: loopId,
        kind: loopKind,
        channelKey: item.targetSessionKey ?? `meeting:${meeting.id}`,
        counterpartyId: item.counterpartyOpenId,
        counterpartyName: item.counterpartyName,
        summary: `[${meeting.title}] ${item.summary}`,
        quote: item.summary,
        sourceEvidenceId: minutesEv.id,
        openedAt: now,
        dueAt: item.dueAt ?? now + 48 * 3600 * 1000,
      });
      createdLoopIds.push(loopId);

      // Generate follow-up Feishu Clue draft in the corresponding session!
      if (item.targetSessionKey) {
        const clue: ClueRecordV1 = {
          id: `clue_mtg_${randomUUID().slice(0, 8)}`,
          sessionKey: item.targetSessionKey,
          sessionTitle: item.targetSessionTitle ?? item.targetSessionKey,
          chatType: item.targetSessionKey.startsWith('p2p:') ? 'p2p' : 'group',
          memberCount: item.targetSessionKey.startsWith('p2p:') ? 2 : 16,
          isExternal: false,
          triggerMsgId: `vc_${meeting.id}`,
          triggerSenderId: item.counterpartyOpenId,
          triggerSenderName: item.counterpartyName ?? '会议纪要',
          category: 'progress_check',
          status: 'needs_you',
          summary: `会后待跟进（${meeting.title}）：${item.summary}`,
          draftText:
            item.followUpDraft ??
            `刚在「${meeting.title}」对齐了这项待办：${item.summary}，这边按约定推进，有进展随时同步。`,
          draftUpdatedCount: 0,
          effectiveTier: 'default',
          redlineReasons: [],
          usedMemories: [
            {
              id: minutesEv.id,
              kind: 'episode',
              summary: `会议纪要 · ${meeting.title}`,
              trustTier: 'internal_trusted',
              occurredAt: now,
              citations: [minutesEv.id],
            },
          ],
          messages: [
            {
              msgId: `vc_note_${loopId}`,
              senderName: '会议参谋',
              senderRole: 'bot',
              text: `来自会议「${meeting.title}」待跟进项：${item.summary}`,
              occurredAt: now,
            },
          ],
          createdAt: now,
          updatedAt: now,
        };
        this.clues.saveClue(clue);
        createdClues.push(clue);
      }
    }

    meeting.stage = 'ended';
    meeting.postSummary = opts.summary;
    meeting.createdLoopIds = createdLoopIds;
    meeting.createdFollowUpClueIds = createdClues.map((c) => c.id);
    meeting.updatedAt = now;
    this.saveMeeting(meeting);

    this.appendAdvisorMessage({
      role: 'briefing',
      content: `散会归档 · 「${meeting.title}」：已写入 ${createdLoopIds.length} 条承诺台账${
        createdClues.length > 0 ? `，并在对应飞书会话生成 ${createdClues.length} 份跟进草稿` : ''
      }。`,
      via: 'system',
      usedMemories: [],
      createdAt: now + 1,
    });

    this.onMeetingEnded?.(meeting);
    this.onStateChange?.('meeting.ended');
    return { meeting, createdLoopIds, createdClues };
  }

  async sendAdvisorQuestion(
    text: string,
    nowMs = Date.now(),
  ): Promise<{ userMsg: ChiefStreamMessageV1; advisorMsg: ChiefStreamMessageV1 }> {
    const clean = text.trim();
    const userMsg = this.appendAdvisorMessage({
      role: 'user',
      content: clean,
      via: 'desktop',
      usedMemories: [],
      createdAt: nowMs,
    });
    const qa = await this.reader.answerQuestion(clean, {
      nowMs,
      useLlm: Boolean(this.router),
    });
    const advisorMsg = this.appendAdvisorMessage({
      role: 'twin',
      content: qa.answer,
      via: 'system',
      usedMemories: qa.usedMemories,
      createdAt: nowMs + 1,
    });
    return { userMsg, advisorMsg };
  }

  listTodayMeetings(limit = 20): MeetingRecordV1[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM v1_meetings ORDER BY scheduled_start_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMeeting(r));
  }

  getMeeting(meetingId: string): MeetingRecordV1 | undefined {
    const row = this.store.db
      .prepare(`SELECT * FROM v1_meetings WHERE id = ?`)
      .get(meetingId) as Record<string, unknown> | undefined;
    return row ? this.rowToMeeting(row) : undefined;
  }

  listAdvisorMessages(limit = 60): ChiefStreamMessageV1[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM v1_meeting_advisor_messages ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      role: r.role as ChiefStreamMessageV1['role'],
      content: String(r.content),
      via: r.via as ChiefStreamMessageV1['via'],
      usedMemories: JSON.parse(String(r.used_memories_json ?? '[]')) as UsedMemoryItem[],
      createdAt: Number(r.created_at),
    }));
  }

  private appendAdvisorMessage(
    input: Omit<ChiefStreamMessageV1, 'id' | 'createdAt'> & { createdAt?: number },
  ): ChiefStreamMessageV1 {
    const msg: ChiefStreamMessageV1 = {
      id: `mamsg_${randomUUID().slice(0, 10)}`,
      role: input.role,
      content: input.content,
      via: input.via,
      usedMemories: input.usedMemories,
      createdAt: input.createdAt ?? Date.now(),
    };
    this.store.db
      .prepare(
        `INSERT INTO v1_meeting_advisor_messages (
          id, role, content, via, used_memories_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.role,
        msg.content,
        msg.via,
        JSON.stringify(msg.usedMemories),
        msg.createdAt,
      );
    return msg;
  }

  private saveMeeting(m: MeetingRecordV1): void {
    this.store.db
      .prepare(
        `INSERT INTO v1_meetings (
          id, title, stage, scheduled_start_at, attendees_json, pre_briefing_text,
          transcript_json, hud_hints_json, post_summary, created_loop_ids_json,
          created_clue_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          stage = excluded.stage,
          pre_briefing_text = excluded.pre_briefing_text,
          transcript_json = excluded.transcript_json,
          hud_hints_json = excluded.hud_hints_json,
          post_summary = excluded.post_summary,
          created_loop_ids_json = excluded.created_loop_ids_json,
          created_clue_ids_json = excluded.created_clue_ids_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        m.id,
        m.title,
        m.stage,
        m.scheduledStartAt,
        JSON.stringify(m.attendees),
        m.preBriefingText ?? null,
        JSON.stringify(m.transcriptLines),
        JSON.stringify(m.hudHints),
        m.postSummary ?? null,
        JSON.stringify(m.createdLoopIds),
        JSON.stringify(m.createdFollowUpClueIds),
        m.updatedAt,
      );
  }

  private rowToMeeting(r: Record<string, unknown>): MeetingRecordV1 {
    return {
      id: String(r.id),
      title: String(r.title),
      stage: r.stage as MeetingStageV1,
      scheduledStartAt: Number(r.scheduled_start_at),
      attendees: JSON.parse(String(r.attendees_json ?? '[]')) as MeetingRecordV1['attendees'],
      preBriefingText: r.pre_briefing_text ? String(r.pre_briefing_text) : undefined,
      transcriptLines: JSON.parse(String(r.transcript_json ?? '[]')) as MeetingRecordV1['transcriptLines'],
      hudHints: JSON.parse(String(r.hud_hints_json ?? '[]')) as MeetingHudHintV1[],
      postSummary: r.post_summary ? String(r.post_summary) : undefined,
      createdLoopIds: JSON.parse(String(r.created_loop_ids_json ?? '[]')) as string[],
      createdFollowUpClueIds: JSON.parse(String(r.created_clue_ids_json ?? '[]')) as string[],
      updatedAt: Number(r.updated_at),
    };
  }
}
