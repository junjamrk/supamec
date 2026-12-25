import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { digest } from '../derive/chat-intake-types.ts'
import { depthNote, limitNote, usageNote, type AutomationResult } from '../proactivity/automation-results.ts'
import type { ReadingBriefEntry } from './brief.ts'
import type { DepthLevel, DepthReason } from './depth.ts'
import { transition, type Mode } from './policy.ts'
import { dailyUsage } from './receipts.ts'

const issue = z.object({ id: z.string(), at: z.number().int() })
const published = "(in_session=1 OR in_briefing=1) AND content->>'kind'='briefing'"

/** The first actual publication covering a timestamp owns it, including when the view is paged.
 * The last cut before the page bounds the lookup. Unpublished notes can wait longer than a day. */
export function briefingWindow(db: DatabaseSync, owner: string, now: number, editions: readonly AutomationResult[]) {
  const visible = new Set<string>()
  let first = now + 1
  for (const entry of editions) {
    if (entry.kind !== 'briefing') continue
    visible.add(entry.id)
    first = Math.min(first, entry.at)
  }
  const prior = db.prepare(`SELECT at FROM automation_results WHERE owner=? AND at<? AND ${published}
    ORDER BY at DESC LIMIT 1`).get(owner, first)
  const after = Number(prior?.at ?? -1)
  const cuts = issue.array().parse(db.prepare(`SELECT id,at FROM automation_results WHERE owner=? AND at>? AND at<=?
    AND ${published} ORDER BY at,rowid`).all(owner, after, now))
  function placement(at: number) {
    if (at <= after || at > now) return
    const cut = cuts.find(row => row.at >= at)
    if (cut && !visible.has(cut.id)) return
    return { publication: cut?.id ?? null, cut: cut?.at ?? now }
  }
  return { after, first, now, placement }
}

const change = depthNote.omit({ kind: true, id: true }).extend({
  session: z.string().min(1), seq: z.number().int().positive(), at: z.number().int().nonnegative(),
  pinned: z.union([z.literal(0), z.literal(1)]).transform(value => value === 1),
})
const levels = { rules: '只按规则处理', judge: '判断', digest: '摘读', deep: '精读' } satisfies Record<DepthLevel, string>
const reasons = {
  initial: '恢复自动分配', productive: '最近几次摘读有收获', handled: '你处理过这里的事项',
  priority: '涉及重要的人、项目或置顶会话', active: '最近活跃', quiet: '连续几次摘读没有新发现',
  dormant: '长时间没有新发现', pinned: '你已将阅读深度固定为',
} satisfies Record<DepthReason, string>

function defaultText(note: z.infer<typeof depthNote>) {
  const { intervalMs: ms, level, reason } = note
  const interval = ms % 3_600_000 === 0 ? ms / 3_600_000 + ' 小时'
    : ms % 60_000 === 0 ? ms / 60_000 + ' 分钟' : ms / 1000 + ' 秒'
  const timing = level === 'digest' || level === 'deep' ? '，每 ' + interval + ' 摘读一次' : ''
  const lead = note.pinned ? reasons.pinned : reasons[reason] + '，阅读深度自动调整为'
  return lead + '「' + levels[level] + '」' + timing + '。'
}

export function depthNotes(
  db: DatabaseSync, owner: string, window: ReturnType<typeof briefingWindow>,
  sessionTitle: (session: string, at: number) => string | undefined,
): ReadingBriefEntry[] {
  const rows = db.prepare(`SELECT seq,session,at,level,pinned,interval_ms intervalMs,reason FROM reading_depth_changes
    WHERE owner=? AND at>? AND at<=? ORDER BY at,seq`).iterate(owner, window.after, window.now)
  const notes: ReadingBriefEntry[] = []
  for (const raw of rows) {
    const parsed = change.safeParse(raw)
    if (!parsed.success) continue
    const { session, seq, at, ...state } = parsed.data
    const issue = window.placement(at)
    if (!issue) continue
    const title = sessionTitle(session, at)
    if (!title) continue
    const id = 'depth-' + digest([owner, session, seq, at])
    const note = depthNote.parse({ ...state, kind: 'depth', id })
    notes.push({ id, at, publication: issue.publication, sessionId: session, title, text: defaultText(note), note })
  }
  return notes
}

function amount(role: string, usage: z.infer<typeof usageNote>['reading']) {
  const { calls, input, output, cached, measured, estimated, unreported, pending, costUsd } = usage
  const details = [role + ' ' + calls + ' 次']
  if (measured + estimated) details.push('新发 ' + (input - cached).toLocaleString('zh-CN') + '、写出 ' + output.toLocaleString('zh-CN') + ' Token'
    + (cached ? '，重读旧内容 ' + cached.toLocaleString('zh-CN') : ''))
  if (estimated) details.push(estimated + ' 次为估算')
  if (unreported > pending) details.push((unreported - pending) + ' 次未报告')
  if (pending) details.push(pending + ' 次结算中')
  if (costUsd !== null) details.push(costUsd.toLocaleString('zh-CN', { maximumSignificantDigits: 6 }) + ' 美元')
  return details.join('，') + '。'
}

const modes = {
  full: '已恢复正常阅读', no_deep: '额度快用完，已暂停拟稿', slow: '已放慢摘读', judge: '只做判断',
  rules: '只按规则处理', paused: '已暂停',
} satisfies Record<Mode, string>

function limitText(note: z.infer<typeof limitNote>) {
  if (!note.pool) return note.reason === 'pause' ? '阅读已暂停。' : '阅读已恢复。'
  const pool = note.pool === 'metered' ? '按量计费' : note.pool === 'local' ? '本机' : '订阅'
  const lane = note.lane === 'history' ? '历史阅读' : '当天阅读'
  return pool + ' · ' + lane + modes[note.mode] + '。'
}

// The pause switch writes every pool and both lanes. Collapse those writes into one physical
// switch change while remembering each pool's prior mode across the interruption.
function* limitChanges(db: DatabaseSync, owner: string, now: number) {
  const rows = db.prepare('SELECT * FROM reading_transitions WHERE owner=? AND at<=? ORDER BY seq').iterate(owner, now)
  const modes = new Map<string, Mode>()
  let paused = false
  for (const raw of rows) {
    const row = transition.parse(raw)
    const { seq, at, ...state } = row
    if (paused !== (state.mode === 'paused')) {
      paused = !paused
      yield { at, note: limitNote.parse({
        kind: 'limit', id: 'limit-' + digest([owner, seq, at, 'global']),
        pool: null, lane: null, mode: paused ? 'paused' : 'full', reason: paused ? 'pause' : 'resume',
        used: 0, ceiling: null, renews: null,
      }) }
    }
    if (paused) continue
    const key = state.pool + '/' + state.lane
    if ((modes.get(key) ?? 'full') === state.mode) continue
    modes.set(key, state.mode)
    yield { at, note: limitNote.parse({ ...state, kind: 'limit', id: 'limit-' + digest([owner, seq, at]) }) }
  }
}

/** Aggregate-only notes open model receipts. Empty session IDs are never conversation links. */
export function modelNotes(db: DatabaseSync, owner: string, window: ReturnType<typeof briefingWindow>): ReadingBriefEntry[] {
  const entries: ReadingBriefEntry[] = []
  for (const { at, ...data } of dailyUsage(db, owner, window.after, window.now)) {
    const issue = window.placement(at)
    if (!issue) continue
    const id = 'usage-' + digest([owner, data.day])
    const note = usageNote.parse({ kind: 'usage', id, ...data })
    const text = amount('阅读', note.reading) + amount('本人', note.owner)
    entries.push({ id, at, publication: issue.publication, sessionId: '', title: data.day + ' 模型用量', text, note })
  }
  for (const { at, note } of limitChanges(db, owner, window.now)) {
    const issue = window.placement(at)
    if (!issue) continue
    entries.push({ id: note.id, at, publication: issue.publication, sessionId: '', title: '阅读变化', text: limitText(note), note })
  }
  return entries.sort((a, b) => a.at - b.at)
}
