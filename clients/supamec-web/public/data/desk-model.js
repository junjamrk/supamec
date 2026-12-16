/**
 * Desk view model, built in the browser from real Core reads (see bootstrap.js). Ported from the
 * desk aggregator of the i18n branch with its simulation removed: no fake jobs, WAL receipts,
 * injected messages or canned commitments. Same output shape, so the UI renders it unchanged.
 *
 * Episodes: ledger obligations, with pending chat requests from the same person in the same project
 * grouped into one card. Edges: clues that join loops across sources, plus same-project links.
 * Editions: Core briefing windows. Jobs: harness runs started from an episode (originRef).
 */
import { isEn } from '../i18n.js'

const L = (zh, en) => (isEn() ? en : zh)
const HOUR = 3_600_000
const BUCKETS = ['pending_me', 'waiting_other', 'snoozed', 'done_today', 'life']

function shortTime(ms) {
  return new Date(ms).toLocaleString(isEn() ? 'en-US' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function hash(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return (h >>> 0).toString(16).padStart(8, '0')
}

const refKind = ref => (typeof ref === 'string' && /^ref:[^/]+\/[^/]+\/([a-z]+)\/[^/]+$/.test(ref) ? ref.split('/')[2] : null)
const obsNumber = ref => /^observation\/private\/([1-9]\d*)$/.exec(ref ?? '')?.[1]
const startedAt = (item, fallback) => Date.parse(item.pendingSince ?? item.history?.[0]?.occurredAt ?? '') || fallback

/** The counterpart's display name from the private ledger fields, never invented. */
function personOf(item) {
  if (item.waitingFor) return item.waitingFor
  const names = Object.entries(item.sourceNames ?? {})
  const participant = names.find(([ref]) => refKind(ref) === 'participant' && ref !== item.owner)
  if (participant) return participant[1]
  const conversation = names.find(([ref]) => refKind(ref) === 'conversation')
  if (conversation) return conversation[1]
  return (isEn() ? item.sourceTitle?.en : item.sourceTitle?.zh) || item.systemOfRecord || L('协作对象', 'Collaborator')
}

function roomFor(item, person, rooms) {
  for (const stream of item.streams ?? []) {
    const native = stream.split('/').pop()
    const hit = rooms.find(r => r.id === native || r.id === stream)
    if (hit) return hit.id
  }
  return rooms.find(r => r.name === person)?.id ?? null
}

function knowledgeOf(item, notifications, knowledge) {
  const ref = notifications.find(n => n.obligationId === item.id)?.knowledgeRefs?.[0]
  if (!ref) return null
  const id = ref.includes('@') ? ref.slice(0, ref.lastIndexOf('@')) : ref
  const kw = knowledge[id]
  if (!kw) return null
  const ms = kw.valueKind === 'duration_ms' ? Number(kw.version.value) : NaN
  return {
    id: kw.version.id,
    revision: kw.version.revision,
    hours: Number.isFinite(ms) && ms > 0 ? Math.round((ms / HOUR) * 10) / 10 : null,
    canEdit: kw.canEdit,
    excerpt: kw.excerpt?.text,
    anchor: kw.version.source?.anchor,
  }
}

function evidenceOf(entry) {
  const ev = entry?.evidence?.find(e => e.kind === 'observation' || e.kind === 'event' || e.kind === 'reply') ?? entry?.evidence?.[0]
  return {
    obsId: ev?.kind === 'observation' ? obsNumber(ev.ref) : undefined,
    eventRef: ev && (ev.kind === 'event' || ev.kind === 'reply') ? ev.ref : undefined,
  }
}

function jobFor(primaryId, harness) {
  const run = harness.runs.filter(r => r.originRef === primaryId).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!run) return null
  const session = harness.sessions.filter(s => s.runId === run.runId).sort((a, b) => b.depth - a.depth)[0]
  const status = run.state === 'stopped' ? 'done' : 'running'
  return {
    id: run.runId,
    agent: session?.runtimeId ?? 'agent',
    episodeId: '',
    status,
    summary: session?.summary || run.blockedReason || run.title,
    bullets: [],
    boundRev: 1,
    startedAt: run.createdAt,
    ...(run.stoppedAt ? { finishedAt: run.stoppedAt } : {}),
    sessionId: session?.sessionId ?? null,
  }
}

function draftFor(group, person, kwRef, roomId) {
  const primary = group.items[0]
  const first = evidenceOf(primary.history?.[0])
  const topics = group.items.map(x => `「${isEn() ? x.conclusionEn || x.conclusion : x.conclusion}」`).join(L('与', ' and '))
  return [
    { text: L(`${person}，`, `Hi ${person} — `) },
    {
      text: topics,
      cite: {
        id: 'msg-primary', kind: L('消息原文', 'Source message'), label: `${person} · ${group.items.length}`,
        detail: group.items.map(x => x.history?.[0]?.reason ?? x.conclusion).join(' / '),
        obligationId: primary.id, eventRef: first.eventRef, obsId: first.obsId, roomId: roomId ?? undefined,
      },
    },
    ...(kwRef?.hours
      ? [
          { text: L('，按我们的 ', ', per our ') },
          {
            text: L(`${kwRef.hours} 小时约定`, `${kwRef.hours}h agreement`),
            cite: {
              id: 'kw', kind: L('签名知识', 'Signed knowledge'), label: `${kwRef.id}@v${kwRef.revision}`,
              detail: kwRef.excerpt ?? `${kwRef.hours}h`, knowledgeId: kwRef.id, knowledgeRev: kwRef.revision,
              knowledgeHours: kwRef.hours, canEditKnowledge: kwRef.canEdit,
            },
          },
        ]
      : []),
    { text: L('，收到，我看一下后回复你。', ' — got it, I will look into it and get back to you.') },
  ]
}

function buildEpisode(key, group, raw, local) {
  const now = raw.fetchedAt
  group.items.sort((a, b) => startedAt(a, now) - startedAt(b, now))
  const primary = group.items[0]
  const project = primary.project || L('默认项目', 'Default')
  const sor = primary.systemOfRecord
  const id = key.startsWith('single:') ? `ep_${primary.id.slice(0, 12)}` : `ep_grp_${hash(key)}`
  const ageHours = Math.max(1, Math.round((now - startedAt(primary, now)) / HOUR))
  const merged = group.items.length
  const status = group.bucket === 'pending_me' ? 'pending' : group.bucket === 'done_today' ? 'done' : 'watching'
  const job = jobFor(primary.id, raw.harness)
  if (job) job.episodeId = id
  const kwRef = knowledgeOf(primary, raw.notifications, raw.knowledge)
  const roomId = roomFor(primary, group.person, raw.chats.items)
  const roomName = raw.chats.items.find(r => r.id === roomId)?.name ?? group.person
  const conclusion = it => (isEn() ? it.conclusionEn || it.conclusion : it.conclusion)
  const title = merged > 1 ? `${project} · ${group.person}${L(`（${merged} 项合并）`, ` (${merged} grouped)`)}` : `${project} · ${conclusion(primary)}`
  const stageLabel = group.bucket === 'snoozed' ? L('已推迟', 'Snoozed')
    : job?.status === 'running' ? L('助手推进中', 'Agent working')
      : job?.status === 'done' ? L('产出待审', 'Output ready')
        : status === 'pending' ? L('待处理', 'To do') : status === 'done' ? L('已完成', 'Done') : L('等待对方', 'Waiting')
  const ownerLabel = status === 'done' ? L('当前状态：已完成', 'Status: done')
    : status === 'watching' ? (group.bucket === 'snoozed' ? L('当前状态：本人已推迟', 'Status: snoozed') : L(`当前责任人：${group.person}`, `Assignee: ${group.person}`))
      : L('当前责任人：我', 'Assignee: me')
  const until = primary.until ?? null
  const tag = group.bucket === 'snoozed'
    ? (until?.time ? L(`推迟至 ${shortTime(Date.parse(until.time))}`, `Until ${shortTime(Date.parse(until.time))}`) : L('已推迟', 'Snoozed'))
    : merged > 1 ? L(`已合并 ${merged} 条 · ${ageHours}h`, `${merged} grouped · ${ageHours}h`)
      : `${(isEn() ? primary.sourceTitle?.en : primary.sourceTitle?.zh) ?? sor} · ${ageHours}h`
  const subBadges = [L(`来源 ${sor}`, `Source ${sor}`)]
  if (kwRef?.hours) subBadges.push(L(`约定 ${kwRef.hours}h (v${kwRef.revision})`, `${kwRef.hours}h rule (v${kwRef.revision})`))
  if (primary.freshness && primary.freshness !== 'FRESH') subBadges.push(primary.freshness)

  const wiki = group.items.map(it => {
    const latest = it.history?.[it.history.length - 1]
    const ev = evidenceOf([...(it.history ?? [])].reverse().find(h => h.evidence?.length) ?? latest)
    const reason = (latest?.reason ?? conclusion(it)).replace(/[。.]+$/u, '')
    const at = shortTime(Date.parse(latest?.occurredAt ?? '') || now)
    return {
      text: L(`${conclusion(it)}，${at} 最新记录：${reason}。`, `${conclusion(it)} — latest at ${at}: ${reason}.`),
      refLabel: ev.obsId ? `observation #${ev.obsId}` : ev.eventRef ? ev.eventRef.split('/').pop() : sor,
      obligationId: it.id, eventRef: ev.eventRef, obsId: ev.obsId, roomId: roomId ?? undefined,
    }
  })

  const timeline = group.items.flatMap(it => (it.history ?? []).map(h => {
    const ev = evidenceOf(h)
    const ms = Date.parse(h.occurredAt) || now
    return {
      at: shortTime(ms), atMs: ms, actor: group.person,
      kind: h.state === 'done' ? L('完结', 'Done') : ev.obsId ? L('实查', 'Verified') : L('消息', 'Message'),
      text: merged > 1 ? `${conclusion(it)}：${h.reason}` : h.reason,
      obligationId: it.id, eventRef: ev.eventRef, obsId: ev.obsId, roomId: roomId ?? undefined,
    }
  })).sort((a, b) => a.atMs - b.atMs)

  return {
    id, title, project, person: group.person, ownerLabel, status, coreBucket: group.bucket, stageLabel, tag, ageHours,
    urgency: status === 'done' ? 0.08 : status === 'watching' ? 0.3 : Math.min(0.98, Math.max(0.35, (ageHours / (kwRef?.hours ?? 48)) * 0.9)),
    mergedCount: merged, primaryId: primary.id, memberIds: group.items.map(x => x.id),
    members: group.items.map(x => ({
      id: x.id, conclusion: conclusion(x), state: x.state, systemOfRecord: x.systemOfRecord,
      actionVersion: x.actionVersion ?? null, undoUntil: x.undoUntil ?? null, until: x.until ?? null,
      replyTargets: x.replyTargets ?? [], hasRuleProposal: true,
      entityKey: x.entityKey, streams: x.streams ?? [], sourceNames: x.sourceNames ?? {}, owner: x.owner,
      waitingFor: x.waitingFor ?? null, evidence: x.evidence ?? [], history: x.history ?? [],
    })),
    systemOfRecord: sor,
    avatar: { monogram: group.person.slice(0, 1) || L('事', 'T'), color: '#e04f33' },
    subBadges, roomId,
    suggestedAgent: status === 'pending' ? raw.defaultAgent : null,
    externalLink: null,
    knowledgeRef: kwRef?.hours ? kwRef : null,
    wiki,
    draftParts: status === 'pending' ? draftFor(group, group.person, kwRef, roomId) : null,
    customDraft: local.drafts[id] ?? null,
    targetLabel: L(`发送至 · ${roomName}`, `To · ${roomName}`),
    job, staleReason: null, blockedBy: null, contextRev: 1, walReceipt: null, feedback: null, timeline, isManualMerge: false,
  }
}

function clusterLedger(raw) {
  const groups = new Map()
  for (const bucket of BUCKETS) {
    for (const item of raw.ledger[bucket] ?? []) {
      const person = personOf(item)
      const chat = bucket === 'pending_me' && (item.streams?.length ?? 0) > 0 && (item.waitingFor || item.sourceNames)
      const key = chat ? `chat:${item.project}:${person}` : `single:${item.id}`
      const group = groups.get(key)
      if (group) group.items.push(item)
      else groups.set(key, { bucket, items: [item], person })
    }
  }
  return groups
}

/** Clues that join two episodes become solid edges; clue blocking relations become watch edges. */
function edgesFrom(episodes, clues) {
  const edges = []
  const seen = new Set()
  const push = edge => {
    const pair = [edge.from, edge.to].sort().join('|')
    if (edge.from === edge.to || seen.has(pair)) return
    seen.add(pair)
    edges.push(edge)
  }
  const episodesOf = clue => episodes.filter(ep => ep.members.some(m =>
    clue.openLoops.some(l => l.loopId === m.id) || m.streams.some(s => clue.streams.includes(s)) || clue.anchors.includes(m.entityKey)))
  const byClue = new Map(clues.map(c => [c.id, episodesOf(c)]))
  for (const clue of clues) {
    const eps = byClue.get(clue.id)
    for (let i = 1; i < eps.length; i++) push({ id: `clue-${clue.id}-${i}`, from: eps[0].id, to: eps[i].id, kind: 'solid', label: clue.title })
    for (const rel of clue.relations) {
      if (rel.kind !== 'blocks') continue
      const from = eps[0]
      const to = byClue.get(rel.clueId)?.[0]
      if (from && to) push({ id: `clue-rel-${clue.id}-${rel.clueId}`, from: from.id, to: to.id, kind: 'watch', label: L(`阻塞 · ${rel.title}`, `Blocks · ${rel.title}`) })
    }
  }
  for (let i = 0; i < episodes.length; i++) {
    for (let j = i + 1; j < episodes.length; j++) {
      const a = episodes[i]
      const b = episodes[j]
      if (a.project === b.project && a.status === 'pending' && b.status === 'pending') {
        push({ id: `proj-${a.id}-${b.id}`, from: a.id, to: b.id, kind: 'dashed', label: L(`同项目 · ${a.project}`, `Same project · ${a.project}`) })
      }
    }
  }
  return edges
}

function editionsFrom(raw, episodes) {
  const pending = episodes.filter(e => e.status === 'pending')
  const top = pending.slice(0, 3).map(e => ({ episodeId: e.id, title: e.title, meta: `${e.project} · ${e.tag}` }))
  const activeRules = raw.rules.filter(r => r.status === 'active').length
  const editions = raw.briefings.map((w, idx) => {
    const slot = shortTime(w.slot)
    const completed = w.items.filter(x => x.group === 'completed').length
    return {
      id: `live-${w.slot}`, isLive: true,
      tab: idx === 0 ? L(`本期简报 (${slot.split(' ').pop()})`, `Digest (${slot.split(' ').pop()})`) : slot,
      vol: `${slot} · ${w.timeZone}`,
      range: `${shortTime(w.since)} – ${shortTime(w.cut)}`,
      headline: completed
        ? L(`本时段 ${completed} 项自动完成，当前 ${pending.length} 项待处理`, `${completed} completed automatically · ${pending.length} items need your review`)
        : L(`本时段记录 ${w.items.length} 项更新，当前 ${pending.length} 项待处理`, `${w.items.length} updates in this window · ${pending.length} items need your review`),
      lead: L(`${shortTime(w.since)} 至 ${shortTime(w.cut)} 的 Core 简报窗口。`, `Core briefing window ${shortTime(w.since)} – ${shortTime(w.cut)}.`),
      items: w.items.map(x => ({
        group: x.group, id: x.item.id, conclusion: x.item.conclusion, project: x.item.project ?? '',
        episodeId: episodes.find(ep => ep.memberIds.includes(x.item.id))?.id ?? null,
      })),
      watches: w.watches.map(wt => ({ id: wt.id, reason: wt.reason, project: wt.project })),
      topPending: top,
      quiet: [
        ...episodes.filter(e => e.status === 'watching').map(e => L(`${e.title}（${e.stageLabel}）保持静默。`, `${e.title} (${e.stageLabel}) stays quiet.`)),
        L(`已启用忽略规则 ${activeRules} 条。`, `${activeRules} ignore rules active.`),
      ],
    }
  })
  if (!editions.length) {
    editions.push({
      id: 'live-snapshot', isLive: true, tab: L('当前快照', 'Live Snapshot'), vol: shortTime(raw.fetchedAt),
      range: L('尚无定时简报窗口', 'No briefing window yet'),
      headline: L(`当前 ${pending.length} 项待处理`, `${pending.length} items awaiting your review`),
      lead: L('Core 尚未跨越定时简报时间点，以下为实时账本摘要。', 'No scheduled briefing yet; this is the live ledger.'),
      items: [], watches: [], topPending: top, quiet: [L(`已启用忽略规则 ${activeRules} 条。`, `${activeRules} ignore rules active.`)],
    })
  }
  return editions
}

export function buildDeskSnapshot(raw, local) {
  const episodes = [...clusterLedger(raw).entries()].map(([key, group]) => buildEpisode(key, group, raw, local))
  const pendingRaw = (raw.ledger.pending_me ?? []).length
  return {
    meta: {
      coreUrl: raw.coreUrl,
      fetchedAt: raw.fetchedAt,
      verificationIncomplete: Boolean(raw.ledger.verificationIncomplete),
      rawCounts: Object.fromEntries(['pending_me', 'waiting_other', 'snoozed', 'done_today'].map(b => [b, (raw.ledger[b] ?? []).length])),
      mergedSaved: Math.max(0, pendingRaw - episodes.filter(e => e.coreBucket === 'pending_me').length),
      feedSources: raw.feedSources,
      sourceIssues: [],
      frozen: Boolean(raw.stop?.stopped),
      walCount: 0,
      ledgerAvailable: raw.ledgerAvailable,
    },
    episodes,
    edges: edgesFrom(episodes, raw.clues),
    editions: editionsFrom(raw, episodes),
    notifications: raw.notifications.map(n => ({
      ...n,
      episodeId: n.obligationId ? episodes.find(ep => ep.memberIds.includes(n.obligationId))?.id ?? null : null,
    })),
    rules: raw.rules,
    knowledge: Object.values(raw.knowledge).map(k => ({
      id: k.version.id, revision: k.version.revision, project: k.version.project,
      hours: k.valueKind === 'duration_ms' ? Math.round((Number(k.version.value) / HOUR) * 10) / 10 : null,
      valueKind: k.valueKind, canEdit: k.canEdit, excerpt: k.excerpt ?? null, anchor: k.version.source?.anchor, ref: k.version.source?.ref,
    })),
    chats: raw.chats,
    walReceipts: [],
    deferredToEvening: [],
    readIssues: local.readIssues,
    chiefReplies: local.chiefReplies,
  }
}
