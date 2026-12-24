import { z } from 'zod'
import type { SuperAgentApiDeps } from '../api/context.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { digest } from '../derive/chat-intake-types.ts'
import { parseRef, participantRefSchema, refSchema, streamSchema } from '../domain.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs.ts'
import type { UnifiedBriefing } from '../notifications/unified-briefing-types.ts'
import { readResults, type AutomationResult, type BriefingLine } from '../proactivity/automation-results.ts'
import type { GradedDigest } from '../proactivity/engine.ts'
import { sessionId } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionStreams } from '../sessions/streams.ts'
import { artifactSensitivity, readingEvidence, readingLine } from './artifacts.ts'
import { briefingWindow, depthNotes, modelNotes } from './brief-notes.ts'
import { rubricVersion } from './rubric.ts'

type Access = Pick<SuperAgentApiDeps, 'store' | 'sourceService' | 'streamSensitivity'>
export type ReadingBriefEntry = BriefingLine & { id: string; at: number; publication: string | null }
const day = 24 * 60 * 60 * 1000
const reference = z.object({
  event: refSchema, stream: streamSchema, member: participantRefSchema,
  scope: z.string(), session: z.string(), version: z.string().min(1), revision: z.string(), source: z.string().min(1),
  occurred: z.string().datetime({ offset: true }),
})
const finding = reference.extend({
  recorded: z.number(), quote: z.string().min(1).max(240), summary: z.string().trim().min(1).max(80),
})

// Authorize findings and notices against the same currently installed account and original evidence.
function accessFor({ store, sourceService, streamSensitivity }: Access, owner: string) {
  const active = store.context.services.readingLane
  const sessions = new Map(sessionStreams(store, owner, sourceService).map(seed => [sessionId(seed), seed]))
  const prefs = new SessionPreferences(store.rawDb).list(owner)
  const grants = new Map<string, ChatLane | undefined>()
  return (row: z.infer<typeof reference>) => {
    const { member, source, stream, event, session } = row
    const seed = sessions.get(session)
    if (!active || !seed || prefs.get(session)?.muted || !seed.streams.includes(stream) ||
        !(seed.readers ?? [seed.source.id]).includes(source)) return
    const account = parseRef(member)
    if (seed.kind === 'connection'
      ? seed.key[2] !== account.tenant || seed.key[3] !== account.nativeId.toLowerCase()
      : seed.key[2] !== member) return
    const grantKey = JSON.stringify([row.scope, row.version])
    if (!grants.has(grantKey)) grants.set(grantKey, active(owner, row.scope, row.version))
    const lane = grants.get(grantKey)
    if (!lane || lane.scope.sessionOwner !== member || lane.scope.stream !== stream || lane.scope.connector !== source) return
    const market = sourceService?.managesInbound(source, member, lane.client)
    if (market ? !sourceService?.hasReadingGrant(source, member, row.version) : !lane.client.projectPerception) return
    if (streamSensitivity?.(stream) === 'l4' || artifactSensitivity(store, lane, [event]) === 'l4') return
    const evidence = readingEvidence(store, lane, event)
    if (!evidence || evidence.stream !== stream || String(evidence.rev ?? '') !== row.revision ||
        evidence.occurredAt !== row.occurred || store.funnel.isMuted(owner, { stream, sender: evidence.author }) ||
        detectL4OrSecretLeak(seed.title).leaked) return
    const message = readingLine(lane, evidence)
    if (message) return { title: seed.title, message }
  }
}

/** 这条发现放不放进截到 cut 的这期简报，以及正文要不要带上消息当天的日期。
 * 重试过的那段消息比这期简报早，但本人一次都没见过，所以只按记录时间判断。 */
export function issueDate(cut: number, recorded: number, occurred: number, retried: boolean, timeZone?: string) {
  if (recorded < cut - day || occurred > cut || (!retried && occurred < cut - day)) return
  const label = (ms: number) => {
    const parts = new Map(new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric', day: 'numeric' })
      .formatToParts(new Date(ms)).map(part => [part.type, part.value]))
    return parts.get('month') + '月' + parts.get('day') + '日'
  }
  const date = label(occurred)
  return { date: date === label(cut) ? null : date }
}

// Reading content is never persisted to automation results or sent to a customization or chat target.
export function readingBriefLines(
  deps: Access, owner: string, now: number, editions: readonly AutomationResult[] = [],
): ReadingBriefEntry[] {
  const { readingLane, usage } = deps.store.context.services
  if (!readingLane && usage?.owner !== owner) return []
  const db = deps.store.rawDb
  const window = briefingWindow(db, owner, now, editions)
  const entries = usage?.owner === owner ? modelNotes(db, owner, window) : []
  if (!readingLane) return entries
  const since = Math.max(window.after + 1, Math.min(window.first, now) - day)
  const zone = usage?.owner === owner ? usage.timeZone : undefined
  const rows = db.prepare(`
    SELECT f.event,f.summary,f.quote,f.recorded,i.source,i.member,i.stream,i.session,i.scope,i.version,i.revision,i.occurred,
      COALESCE(i.digest_tries,0) tries
    FROM reading_findings f JOIN reading_items i USING(owner,scope,version,event)
    WHERE f.owner=? AND f.kind='brief' AND f.target='' AND f.recorded BETWEEN ? AND ?
      AND i.rules IS NULL AND i.lane='live' AND i.rubric=? AND i.digest_at IS NOT NULL
      AND i.digest_call=f.call
    ORDER BY f.recorded,f.event`).iterate(owner, since, now, rubricVersion)
  let access: ReturnType<typeof accessFor> | undefined
  const authorize = (row: z.infer<typeof reference>) => (access ??= accessFor(deps, owner))(row)
  // 放弃重试的那段不能悄悄消失：只报数量和会话，不带原文。
  for (const raw of db.prepare(`SELECT f.recorded,f.summary,i.event,i.source,i.member,i.stream,i.session,i.scope,
      i.version,i.revision,i.occurred FROM reading_findings f JOIN reading_items i USING(owner,scope,version,event)
    WHERE f.owner=? AND f.kind='unread' AND f.recorded BETWEEN ? AND ? AND i.rules IS NULL AND i.rubric=?
    ORDER BY f.recorded,f.event`).iterate(owner, since, now, rubricVersion)) {
    const row = reference.safeParse(raw).data
    const issue = row && window.placement(Number(raw.recorded))
    const source = issue && authorize(row)
    if (!row || !issue || !source) continue
    entries.push({ id: 'unread-' + digest([owner, row.event]), at: Number(raw.recorded),
      publication: issue.publication, sessionId: row.session, title: source.title, text: String(raw.summary) })
  }
  // 只在本人查看时投影已确认的自动发送，不把消息副本写到定时任务里。
  for (const raw of db.prepare(`SELECT * FROM reading_items WHERE owner=? AND draft IS NOT NULL
    AND (rules IS NULL OR rules='echo') AND notified_at BETWEEN ? AND ?`).iterate(owner, since, now)) {
    const row = reference.safeParse(raw).data
    const sent = deps.store.outbound.getIntent(owner, String(raw.draft))
    if (!row || !sent || sent.state !== 'confirmed' || sent.autonomy !== 'silent_auto' ||
        sent.sourceAuto?.inboundMessageId !== row.event || sent.target !== row.stream || sent.op.kind !== 'send') continue
    const followUp = sent.sourceReply?.followUp
    if (raw.rules === 'echo' && (!followUp?.receipt || followUp.event !== row.event)) continue
    const at = sent.resolvedAt ?? sent.updatedAt
    const issue = window.placement(at)
    const source = issue && authorize(row)
    const text = sent.effectiveText ?? sent.op.text
    if (source && issue && !detectL4OrSecretLeak(text).leaked) {
      entries.push({ id: 'sent-' + sent.idempotencyKey, at, publication: issue.publication, sessionId: row.session,
        title: source.title, text: (followUp ? '分身已跟进 · ' : '分身已回复 · ') + text.slice(0, 240) })
    }
  }
  const seen = new Set<string>()
  for (const raw of rows) {
    const row = finding.safeParse(raw).data
    if (!row) continue
    const { event, session, recorded } = row
    const issue = window.placement(recorded)
    if (!issue) continue
    const { cut, publication } = issue
    const at = Date.parse(row.occurred)
    const placed = issueDate(cut, recorded, at, Number(raw.tries) > 0, zone)
    if (!placed) continue
    const source = authorize(row)
    if (!source?.message.text.includes(row.quote) || detectL4OrSecretLeak(row.summary).leaked) continue
    const text = (placed.date ? placed.date + ' · ' : '') + row.summary.replace(/\s+/gu, ' ')
    const duplicate = digest([publication, session, text])
    if (seen.has(event) || seen.has(duplicate)) continue
    seen.add(event)
    seen.add(duplicate)
    entries.push({ id: 'reading-' + digest([owner, event]), at: recorded, publication, sessionId: session, title: source.title, text })
  }

  // Notices are chronological. A valid earlier receipt can also authorize later changes to that session.
  const titles = new Map<string, string>()
  const refs = db.prepare(`SELECT event,stream,member,scope,session,version,revision,source,occurred FROM reading_items
    WHERE owner=? AND session=? AND received<=? AND rules IS NULL AND rubric=?
      AND judge_wait IS NOT 'permission' AND digest_wait IS NOT 'permission'
      AND deep_wait IS NOT 'permission' AND graph_wait IS NOT 'permission'`)
  const notes = depthNotes(db, owner, window, (session, at) => {
    const title = titles.get(session)
    if (title) return title
    for (const raw of refs.iterate(owner, session, at, rubricVersion)) {
      const row = reference.safeParse(raw).data
      const source = row && authorize(row)
      if (!source) continue
      titles.set(session, source.title)
      return source.title
    }
  })
  return entries.concat(notes).sort((a, b) => a.at - b.at)
}

export function latestReadingBrief(deps: Access, owner: string, now: number) {
  const latest = readResults(deps.store.rawDb, owner).find(r => r.kind === 'briefing' && r.session && r.at >= now - day)
  return readingBriefLines(deps, owner, now, latest ? [latest] : []).filter(item => item.note || item.at >= now - day)
}

/** Owner query only. Use the same projection for the chief session and the briefing list. */
export function ownerResults(
  deps: Access, owner: string, now: number, filter?: { sessionId: string },
): AutomationResult[] {
  const results = readResults(deps.store.rawDb, owner, filter)
  if (filter && !results.some(item => item.kind === 'briefing')) return results
  const pending: AutomationResult[] = []
  const byIssue = new Map<string, BriefingLine[]>()
  for (const { id, at, publication, ...line } of readingBriefLines(deps, owner, now, results)) {
    if (publication) {
      const lines = byIssue.get(publication) ?? []
      lines.push(line)
      byIssue.set(publication, lines)
    } else if (!filter) {
      pending.push({ id, at, ...line, routineId: 'reading', agentSpecId: '',
        briefing: true, session: false, kind: 'result', lines: [] })
    }
  }
  const visible = results.flatMap(item => {
    if (item.kind !== 'briefing') return [item]
    const extra = byIssue.get(item.id)
    if (!extra) return item.text || item.lines.length ? [item] : []
    const readingLines: BriefingLine[] = []
    const key = (line: BriefingLine) => line.note?.id ?? JSON.stringify([line.sessionId, line.text])
    const shown = new Set(item.lines.map(key))
    for (const row of extra) {
      const id = key(row)
      if (shown.has(id)) continue
      shown.add(id)
      readingLines.push(row)
    }
    return [{ ...item, readingLines }]
  })
  return [...pending.reverse(), ...visible]
}

/**
 * C6 (Major #12 fix): Groups briefing entries by each entry's OWN matter/clue frame
 * (matching matter ID / legacy ID / entity refs / title first, falling back to a unique
 * single-clue session only when unambiguous — never blindly using the latest session matter).
 */
export function groupBriefingEntriesByClue(
  store: Access['store'],
  owner: string,
  entries: readonly (ReadingBriefEntry & { readonly matterId?: string; readonly clueFrameId?: string | null })[],
): Array<{ readonly clueId: string | null; readonly clueTitle: string; readonly entries: readonly ReadingBriefEntry[] }> {
  const db = store.rawDb
  const hasMatters = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get())
  const hasSituations = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='situations'").get())
  const byMatterId = hasMatters
    ? db.prepare(`
        SELECT clue_frame_id FROM matters
        WHERE owner = ? AND clue_frame_id IS NOT NULL
          AND (matter_id = ? OR legacy_id = ? OR EXISTS(SELECT 1 FROM json_each(entity_refs_json) WHERE value = ?))
        LIMIT 1
      `)
    : null
  const bySessionDistinctClues = hasMatters
    ? db.prepare(`
        SELECT DISTINCT clue_frame_id FROM matters
        WHERE owner = ? AND clue_frame_id IS NOT NULL
          AND (primary_session_id = ? OR EXISTS(SELECT 1 FROM json_each(session_ids_json) WHERE value = ?))
        LIMIT 2
      `)
    : null
  const sitTitle = hasSituations
    ? db.prepare('SELECT title FROM situations WHERE owner = ? AND situation_id = ? LIMIT 1')
    : null

  const groups = new Map<string, { clueId: string | null; clueTitle: string; entries: ReadingBriefEntry[] }>()
  for (const entry of entries) {
    let clueId: string | null = entry.clueFrameId ?? null
    if (!clueId && byMatterId) {
      const lookupId = entry.matterId ?? entry.id
      const ownRow = byMatterId.get(owner, lookupId, lookupId, lookupId) as { clue_frame_id?: string } | undefined
      if (ownRow?.clue_frame_id) clueId = String(ownRow.clue_frame_id)
    }
    if (!clueId && bySessionDistinctClues && entry.sessionId) {
      const sessionClues = bySessionDistinctClues.all(owner, entry.sessionId, entry.sessionId) as Array<{ clue_frame_id?: string }>
      // Only inherit a session clue when all framed matters in that session belong to ONE unambiguous clue.
      if (sessionClues.length === 1 && sessionClues[0]?.clue_frame_id) {
        clueId = String(sessionClues[0].clue_frame_id)
      }
    }
    const key = clueId ?? '__other__'
    let bucket = groups.get(key)
    if (!bucket) {
      const title = clueId && sitTitle
        ? (sitTitle.get(owner, clueId) as { title?: string } | undefined)?.title
        : undefined
      bucket = { clueId, clueTitle: title ?? (clueId ? `线索 ${clueId.slice(0, 12)}` : '其他动态'), entries: [] }
      groups.set(key, bucket)
    }
    bucket.entries.push(entry)
  }
  return [...groups.values()].sort((a, b) => Number(a.clueId === null) - Number(b.clueId === null) || b.entries.length - a.entries.length)
}

/** Enrich only the manual owner's response. Keep SSE, system notifications and the saved briefing untouched. */
export function ownerDigest(graded: GradedDigest, entries: ReadingBriefEntry[], saved?: UnifiedBriefing) {
  if (!entries.length) return saved ? { ...graded, unified_briefing: saved } : graded
  const lines: GradedDigest['sections']['brief'] = entries.map(({ id, text, title }) => ({
    id, title: text, category: 'reading', disposition: 'brief', reason: title,
  }))
  const total = graded.counts.brief + lines.length
  // Both upstream renderers include the original count in the first line.
  const header = (text: string) => text.replace(' · 简报 ' + graded.counts.brief + ' · ', ' · 简报 ' + total + ' · ')
  const more = '\n' + entries.map(item => item.title + ' · ' + item.text).join('\n')
  const digestView = {
    ...graded, text: header(graded.text) + more,
    counts: { ...graded.counts, brief: total },
    sections: { ...graded.sections, brief: [...graded.sections.brief, ...lines] },
  }
  if (!saved) return digestView
  const extra = lines.map(row => ({ ...row, project: row.reason, dueAt: null }))
  const sections = { ...saved.sections, funnel_brief: [...saved.sections.funnel_brief, ...extra] }
  const { owner, trigger, slot } = saved
  return { ...digestView, unified_briefing: {
    ...saved, sections, contentHash: digest({ owner, trigger, slot, sections }), text: header(saved.text) + more,
    ...(saved.summaryLine && { summaryLine: header(saved.summaryLine) }),
    counts: { ...saved.counts, funnel_brief: sections.funnel_brief.length },
    ...(saved.planes && { planes: { ...saved.planes, brief: [...saved.planes.brief, ...extra] } }),
  } }
}
