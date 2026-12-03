import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import type { DelegationEngine } from '../delegation.js';
import type { KnowledgeEngine } from '../knowledge.js';
import type { CommandRunner } from '../types.js';

export interface FeishuMinutesActionItem {
  task: string;
  owner?: string;
  due?: string;
}

export interface FeishuMinutesRecord {
  id: string;
  source: 'feishu_vc' | 'feishu_minutes_upload';
  title: string;
  meeting_id?: string | null;
  minute_token?: string | null;
  url?: string | null;
  participants: string[];
  summary: string;
  verbatim_excerpt: string;
  full_markdown: string;
  action_items: FeishuMinutesActionItem[];
  knowledge_source_id?: string | null;
  started_at?: number | null;
  synced_at: number;
}

export interface FeishuMinutesPipelineOptions {
  db: SpyDb;
  bus: EventBus;
  cmd: CommandRunner;
  knowledge: KnowledgeEngine;
  delegation?: DelegationEngine;
  stateDir: string;
  larkCliBin?: string;
  ffmpegBin?: string;
  profileProvider?: () => string;
  selfNamesProvider?: () => string[];
  now?: () => number;
}

function safeJson(raw: string): Record<string, unknown> | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const parsed: unknown = JSON.parse(t);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function extractItemsArray(payload: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!payload) return [];
  const data = (payload.data as Record<string, unknown> | undefined) ?? payload;
  for (const cand of [
    data.items,
    data.meetings,
    data.meeting_list,
    data.minutes,
    data.list,
    payload.items,
    payload.meetings,
  ]) {
    if (Array.isArray(cand)) {
      return cand.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}

function extractFirstString(obj: Record<string, unknown> | null, keys: string[]): string | null {
  if (!obj) return null;
  const data = (obj.data as Record<string, unknown> | undefined) ?? obj;
  for (const container of [data, obj]) {
    for (const k of keys) {
      const v = container[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return null;
}

function readNotesOutputDir(dir: string): { summary: string; verbatim: string; actionItems: FeishuMinutesActionItem[]; fullMarkdown: string } {
  let summary = '';
  let verbatim = '';
  const actionItems: FeishuMinutesActionItem[] = [];
  const parts: string[] = [];

  if (existsSync(dir)) {
    const files = readdirSync(dir)
      .filter((f) => /\.(?:md|txt|json)$/i.test(f))
      .sort();
    for (const f of files) {
      const fullPath = join(dir, f);
      let raw = '';
      try {
        raw = readFileSync(fullPath, 'utf8').trim();
      } catch {
        continue;
      }
      if (!raw) continue;
      if (f.endsWith('.json')) {
        const parsed = safeJson(raw);
        const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed;
        if (data) {
          const sum = extractFirstString(data, ['summary', 'ai_summary', 'notes', 'abstract']);
          if (sum && !summary) summary = sum;
          const trans = extractFirstString(data, ['transcript', 'verbatim', 'content', 'markdown']);
          if (trans && !verbatim) verbatim = trans;
          if (Array.isArray(data.action_items) || Array.isArray(data.todos)) {
            const rawTodos = (data.action_items ?? data.todos) as unknown[];
            for (const item of rawTodos) {
              if (typeof item === 'string' && item.trim()) {
                actionItems.push({ task: item.trim() });
              } else if (item && typeof item === 'object') {
                const o = item as Record<string, unknown>;
                const task = String(o.task ?? o.title ?? o.content ?? o.summary ?? '').trim();
                if (task) {
                  actionItems.push({
                    task,
                    owner: typeof o.owner === 'string' ? o.owner : typeof o.assignee === 'string' ? o.assignee : undefined,
                    due: typeof o.due === 'string' ? o.due : typeof o.ddl === 'string' ? o.ddl : undefined,
                  });
                }
              }
            }
          }
        }
      } else {
        parts.push(`## ${f}\n\n${raw}`);
        if (/note|summary|纪要|总结/i.test(f) && !summary) {
          summary = raw.slice(0, 1200);
        } else if (/verbatim|transcript|逐字稿/i.test(f) && !verbatim) {
          verbatim = raw;
        }
      }
    }
  }

  const fullMarkdown =
    parts.join('\n\n---\n\n') ||
    [
      summary ? `## 会议总结\n${summary}` : '',
      verbatim ? `## 逐字稿\n${verbatim}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

  if (!summary && fullMarkdown) {
    summary = fullMarkdown
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith('#'))
      .slice(0, 6)
      .join(' ')
      .slice(0, 320);
  }

  // Extract markdown todo checkboxes if none parsed from JSON
  if (actionItems.length === 0 && fullMarkdown) {
    for (const line of fullMarkdown.split(/\r?\n/)) {
      const m = line.match(/^\s*[-*]\s*(?:\[\s*\]\s*)?(?:待办|TODO|Action|行动项)?[:：]?\s*(.{6,140})$/i);
      if (m?.[1] && /待办|跟进|负责|完成|提交|排查|确认|输出|TODO|Action/i.test(line)) {
        actionItems.push({ task: m[1].trim() });
      }
    }
  }

  return {
    summary: summary || '已同步飞书官方会议纪要',
    verbatim: verbatim || fullMarkdown,
    actionItems: actionItems.slice(0, 10),
    fullMarkdown,
  };
}

export class FeishuMinutesPipeline {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly cmd: CommandRunner;
  private readonly knowledge: KnowledgeEngine;
  private readonly delegation?: DelegationEngine;
  private readonly minutesDir: string;
  private readonly larkCliBin: string;
  private readonly ffmpegBin: string;
  private readonly profileProvider?: () => string;
  private readonly selfNamesProvider?: () => string[];
  private readonly now: () => number;

  constructor(opts: FeishuMinutesPipelineOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.cmd = opts.cmd;
    this.knowledge = opts.knowledge;
    this.delegation = opts.delegation;
    this.minutesDir = join(opts.stateDir, 'meetings', 'feishu-minutes');
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.ffmpegBin = opts.ffmpegBin ?? 'ffmpeg';
    this.profileProvider = opts.profileProvider;
    this.selfNamesProvider = opts.selfNamesProvider;
    this.now = opts.now ?? (() => Date.now());
    mkdirSync(this.minutesDir, { recursive: true });
  }

  private withProfile(args: string[]): string[] {
    const profile = this.profileProvider?.()?.trim() || '';
    return profile ? [...args, '--profile', profile] : args;
  }

  listSyncedMinutes(limit = 20): FeishuMinutesRecord[] {
    const raw = this.db.getCursor('feishu_minutes:records');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as FeishuMinutesRecord[];
      return Array.isArray(parsed) ? parsed.slice(0, limit) : [];
    } catch {
      return [];
    }
  }

  private saveSyncedRecord(rec: FeishuMinutesRecord): void {
    const existing = this.listSyncedMinutes(50).filter((r) => r.id !== rec.id);
    const next = [rec, ...existing].slice(0, 50);
    this.db.setCursor('feishu_minutes:records', JSON.stringify(next), this.now());
  }

  /**
   * Syncs recent Feishu Video Meetings (`lark-cli vc +search` -> `vc +notes` + participants)
   * and ingests their official speaker-named verbatim transcripts + summaries into GBrain work memory!
   */
  async syncRecentVcMeetings(opts: {
    lookbackHours?: number;
    maxMeetings?: number;
    meetingIds?: string[];
  } = {}): Promise<{ ok: boolean; synced: FeishuMinutesRecord[]; error?: string }> {
    const ts = this.now();
    const lookbackHours = Math.max(1, Math.min(168, opts.lookbackHours ?? 48));
    const maxMeetings = Math.max(1, Math.min(10, opts.maxMeetings ?? 5));
    const startIso = new Date(ts - lookbackHours * 3_600_000).toISOString();
    const endIso = new Date(ts).toISOString();

    let targetMeetings: Array<{ meetingId: string; title: string; minuteToken?: string; startedAt?: number }> = [];

    if (opts.meetingIds && opts.meetingIds.length > 0) {
      targetMeetings = opts.meetingIds.map((id) => ({ meetingId: id.trim(), title: `飞书会议 ${id.trim()}` }));
    } else {
      const searchRes = await this.cmd
        .run(
          this.larkCliBin,
          this.withProfile([
            'vc',
            '+search',
            '--as',
            'user',
            '--start',
            startIso,
            '--end',
            endIso,
            '--json',
          ]),
          { timeoutMs: 20_000 },
        )
        .catch((err) => ({ code: 1, stdout: '', stderr: String(err) }));

      if (searchRes.code !== 0) {
        return {
          ok: false,
          synced: [],
          error: (searchRes.stderr || searchRes.stdout || 'lark-cli vc +search 失败').trim().slice(0, 200),
        };
      }

      const items = extractItemsArray(safeJson(searchRes.stdout));
      for (const item of items.slice(0, maxMeetings)) {
        const mid = String(item.meeting_id ?? item.id ?? '').trim();
        if (!mid) continue;
        const topic = String(item.topic ?? item.title ?? item.subject ?? `飞书会议 ${mid.slice(-6)}`).trim();
        const minuteToken =
          typeof item.minute_token === 'string' && item.minute_token.trim()
            ? item.minute_token.trim()
            : undefined;
        const startRaw = Number(item.start_time ?? item.started_at ?? 0);
        const startedAt = startRaw > 1e12 ? startRaw : startRaw > 0 ? startRaw * 1000 : undefined;
        targetMeetings.push({ meetingId: mid, title: topic, minuteToken, startedAt });
      }
    }

    const synced: FeishuMinutesRecord[] = [];
    for (const m of targetMeetings) {
      const safeId = m.meetingId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const outDir = join(this.minutesDir, `vc_${safeId}`);
      mkdirSync(outDir, { recursive: true });

      const notesArgs = this.withProfile([
        'vc',
        '+notes',
        '--as',
        'user',
        ...(m.minuteToken ? ['--minute-tokens', m.minuteToken] : ['--meeting-ids', m.meetingId]),
        '--output-dir',
        outDir,
        '--overwrite',
        '--json',
      ]);
      const notesRes = await this.cmd.run(this.larkCliBin, notesArgs, { timeoutMs: 25_000 }).catch(() => null);
      if (!notesRes || notesRes.code !== 0) continue;

      const parsedNotes = safeJson(notesRes.stdout);
      const minuteToken =
        m.minuteToken ?? extractFirstString(parsedNotes, ['minute_token', 'token']) ?? null;
      const url = extractFirstString(parsedNotes, ['url', 'minute_url', 'note_url']) ?? null;

      // Best-effort participants snapshot
      const participants: string[] = [];
      try {
        const partRes = await this.cmd.run(
          this.larkCliBin,
          this.withProfile([
            'vc',
            'meeting',
            'get',
            '--as',
            'user',
            '--meeting-id',
            m.meetingId,
            '--with-participants',
            '--json',
          ]),
          { timeoutMs: 12_000 },
        );
        if (partRes.code === 0) {
          const pJson = safeJson(partRes.stdout);
          const pData = (pJson?.data as Record<string, unknown> | undefined) ?? pJson;
          const list = Array.isArray(pData?.participants) ? (pData.participants as Array<Record<string, unknown>>) : [];
          for (const p of list) {
            const name = String(p.user_name ?? p.name ?? '').trim();
            if (name && !participants.includes(name)) participants.push(name);
          }
        }
      } catch {
        // participants optional
      }

      const extracted = readNotesOutputDir(outDir);
      if (extracted.fullMarkdown.trim().length < 20) continue;

      const rec = await this.ingestIntoWorkspace({
        id: `vc_${safeId}`,
        source: 'feishu_vc',
        title: m.title,
        meeting_id: m.meetingId,
        minute_token: minuteToken,
        url,
        participants,
        summary: extracted.summary,
        verbatim_excerpt: extracted.verbatim.slice(0, 1800),
        full_markdown: extracted.fullMarkdown,
        action_items: extracted.actionItems,
        started_at: m.startedAt ?? ts,
        synced_at: ts,
      });
      synced.push(rec);
    }

    return { ok: true, synced };
  }

  /**
   * Uploads a local meeting recording (WAV/M4A/MP3) to official Feishu Minutes via:
   * `ffmpeg (wav -> m4a)` -> `lark-cli drive +upload` -> `lark-cli minutes +upload` -> `lark-cli vc +notes --minute-tokens`
   * giving official ByteDance Seed-ASR + speaker diarization + chapters + todos!
   */
  async uploadAudioToFeishuMinutes(opts: {
    audioPath: string;
    title: string;
    meetingId?: string;
    pollNotes?: boolean;
  }): Promise<{ ok: boolean; record?: FeishuMinutesRecord; minuteToken?: string; url?: string; error?: string }> {
    const ts = this.now();
    if (!existsSync(opts.audioPath)) {
      return { ok: false, error: `录音文件不存在：${opts.audioPath}` };
    }
    const st = statSync(opts.audioPath);
    if (st.size < 4096) {
      return { ok: false, error: '录音文件过短或为空，已跳过上传飞书妙记' };
    }

    // Compress large raw WAV to compact M4A via ffmpeg when available
    let uploadPath = opts.audioPath;
    if (opts.audioPath.toLowerCase().endsWith('.wav')) {
      const m4aPath = opts.audioPath.replace(/\.wav$/i, '.m4a');
      const conv = await this.cmd
        .run(
          this.ffmpegBin,
          ['-y', '-i', opts.audioPath, '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '16000', m4aPath],
          { timeoutMs: 45_000 },
        )
        .catch(() => null);
      if (conv && conv.code === 0 && existsSync(m4aPath)) {
        uploadPath = m4aPath;
      }
    }

    // Step 1: Upload audio file to Feishu Drive
    const driveRes = await this.cmd
      .run(
        this.larkCliBin,
        this.withProfile(['drive', '+upload', '--as', 'user', '--file', uploadPath, '--json']),
        { timeoutMs: 60_000 },
      )
      .catch((err) => ({ code: 1, stdout: '', stderr: String(err) }));

    if (driveRes.code !== 0) {
      return {
        ok: false,
        error: `上传录音到飞书云空间失败：${(driveRes.stderr || driveRes.stdout).trim().slice(0, 180)}`,
      };
    }
    const fileToken = extractFirstString(safeJson(driveRes.stdout), ['file_token', 'token']);
    if (!fileToken) {
      return { ok: false, error: '飞书云空间未返回 file_token' };
    }

    // Step 2: Create official Feishu Minutes from uploaded file_token
    const minRes = await this.cmd
      .run(
        this.larkCliBin,
        this.withProfile([
          'minutes',
          '+upload',
          '--as',
          'user',
          '--file-token',
          fileToken,
          '--title',
          opts.title || basename(uploadPath),
          '--json',
        ]),
        { timeoutMs: 45_000 },
      )
      .catch((err) => ({ code: 1, stdout: '', stderr: String(err) }));

    if (minRes.code !== 0) {
      return {
        ok: false,
        error: `生成飞书妙记失败：${(minRes.stderr || minRes.stdout).trim().slice(0, 180)}`,
      };
    }

    const minJson = safeJson(minRes.stdout);
    const minuteToken = extractFirstString(minJson, ['minute_token', 'token']);
    const minuteUrl =
      extractFirstString(minJson, ['url', 'minute_url']) ??
      (minuteToken ? `https://bytedance.larkoffice.com/minutes/${minuteToken}` : null);

    let extracted = {
      summary: `已上传本地录音至飞书妙记（${opts.title}），云端正在完成高精度转写与说话人分离。`,
      verbatim: '',
      actionItems: [] as FeishuMinutesActionItem[],
      fullMarkdown: `# 飞书妙记：${opts.title}\n\n- 妙记链接：${minuteUrl || minuteToken || '已生成'}\n- 源文件：\`${basename(uploadPath)}\``,
    };

    // Step 3: Fetch notes immediately if ready (or caller can re-sync once Feishu finishes transcribing)
    if (minuteToken && opts.pollNotes !== false) {
      const outDir = join(this.minutesDir, `min_${minuteToken.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
      mkdirSync(outDir, { recursive: true });
      const notesRes = await this.cmd
        .run(
          this.larkCliBin,
          this.withProfile([
            'vc',
            '+notes',
            '--as',
            'user',
            '--minute-tokens',
            minuteToken,
            '--output-dir',
            outDir,
            '--overwrite',
            '--json',
          ]),
          { timeoutMs: 25_000 },
        )
        .catch(() => null);
      if (notesRes && notesRes.code === 0) {
        const read = readNotesOutputDir(outDir);
        if (read.fullMarkdown.trim().length >= 25) {
          extracted = read;
        }
      }
    }

    const record = await this.ingestIntoWorkspace({
      id: minuteToken ? `min_${minuteToken}` : `rec_${ts}`,
      source: 'feishu_minutes_upload',
      title: opts.title,
      meeting_id: opts.meetingId ?? null,
      minute_token: minuteToken,
      url: minuteUrl,
      participants: [],
      summary: extracted.summary,
      verbatim_excerpt: extracted.verbatim.slice(0, 1800),
      full_markdown: extracted.fullMarkdown,
      action_items: extracted.actionItems,
      started_at: ts,
      synced_at: ts,
    });

    return { ok: true, record, minuteToken: minuteToken ?? undefined, url: minuteUrl ?? undefined };
  }

  private async ingestIntoWorkspace(record: FeishuMinutesRecord): Promise<FeishuMinutesRecord> {
    const markdown = [
      `# 会议纪要 · ${record.title}`,
      ...(record.url ? [`- 官方飞书妙记：${record.url}`] : []),
      ...(record.participants.length > 0 ? [`- 参会人：${record.participants.join('、')}`] : []),
      '',
      '## 核心结论',
      record.summary,
      ...(record.action_items.length > 0
        ? [
            '',
            '## 行动项（Action Items）',
            ...record.action_items.map(
              (a) => `- ${a.task}${a.owner ? `（负责人：${a.owner}）` : ''}${a.due ? ` · DDL ${a.due}` : ''}`,
            ),
          ]
        : []),
      '',
      record.full_markdown.slice(0, 14_000),
    ].join('\n');

    const ingested = await this.knowledge
      .ingest({
        input: markdown,
        title: `会议纪要 · ${record.title}`,
        origin_mode: 'auto_meeting',
        category: 'doc',
        scope: 'work',
        trust_tier: 'tool_observed',
        use_codex_skill: false,
      })
      .catch(() => null);

    const saved: FeishuMinutesRecord = {
      ...record,
      knowledge_source_id: ingested?.source?.id ?? null,
    };
    this.saveSyncedRecord(saved);

    // Create a clean follow-up Matter if there are actionable items assigned to the user (or unowned)
    if (this.delegation && saved.action_items.length > 0) {
      const selfNames = (this.selfNamesProvider?.() ?? ['我']).map((s) => s.toLowerCase());
      const relevantItems = saved.action_items.filter(
        (item) =>
          !item.owner ||
          selfNames.some((n) => n && item.owner!.toLowerCase().includes(n)),
      );
      if (relevantItems.length > 0) {
        const draftLines = [
          `会议「${saved.title}」纪要已同步：`,
          ...relevantItems.slice(0, 4).map((a) => `• ${a.task}${a.due ? `（${a.due}）` : ''}`),
        ].join('\n');
        await this.delegation.createOrUpdateMatter({
          id: `mtr_minutes_${saved.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)}`,
          origin_session_key: saved.meeting_id ? `meeting:${saved.meeting_id}` : 'chief',
          origin_title: `会议纪要 · ${saved.title}`,
          kind: 'meeting_followup',
          category: 'fact',
          priority: 'briefing',
          title: `📝 会议待办确认：${saved.title}`,
          judgment: saved.summary.slice(0, 120),
          confidence: 0.86,
          draft_text: draftLines,
          evidence: [
            {
              source_type: 'lark_doc',
              title: saved.title,
              snippet: saved.summary.slice(0, 180),
              ...(saved.url ? { url: saved.url } : {}),
            },
          ],
          force_approve: true,
        });
      }
    }

    return saved;
  }
}
