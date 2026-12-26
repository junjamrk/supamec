/**
 * One refresh of everything the desk renders, read from Core in parallel. Each read degrades on its
 * own. Brain sections distinguish failed reads from empty results and skipped local-only routes.
 */
import { buildDeskSnapshot } from './desk-model.js'
import { buildMeView } from './me-model.js'
import { buildRuntimeView } from './runtime-model.js'
import { buildWorkspace } from './workspace.js'
import { indexSessions } from './session-model.js'
import { chiefMessages } from './chief.js'
import { localState } from './local-state.js'

const PROBE_TTL_MS = 60_000

/** Runtime probing runs canaries; reuse its answer for a minute. */
const probeCache = { at: 0, value: null }

async function settle(promise, fallback) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, value: fallback, status: error?.status ?? 0 }
  }
}

async function probe(core) {
  if (probeCache.value && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.value
  const value = await core.get('/api/runtimes/probe')
  probeCache.at = Date.now()
  probeCache.value = value
  return value
}

async function knowledgeFor(core, notifications) {
  const ids = [...new Set(notifications.flatMap(n => n.knowledgeRefs ?? []).map(ref => (ref.includes('@') ? ref.slice(0, ref.lastIndexOf('@')) : ref)))]
  const entries = await Promise.all(ids.slice(0, 20).map(async id => [id, (await settle(core.get(`/api/knowledge/${encodeURIComponent(id)}`), null)).value]))
  return Object.fromEntries(entries.filter(([, kw]) => kw))
}

const LOG_STATUS = { working: 'running', blocked: 'running', done: 'done', failed: 'stale' }

/** Per-runtime activity: its harness sessions, newest first. */
function agentLogsOf(runtime, episodes) {
  const logs = Object.create(null)
  for (const s of [...runtime.sessions].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const last = s.turns.at(-1)
    ;(logs[s.runtimeId] ??= []).push({
      id: s.id, at: s.updatedAt, episodeId: episodes.find(ep => ep.primaryId === s.originRef)?.id ?? '', episodeTitle: s.title, status: LOG_STATUS[s.status] ?? 'idle',
      title: s.title, detail: last?.response || last?.prompt || '', boundRev: 1,
    })
  }
  return logs
}

export async function loadBootstrap(core, connection, openedRun) {
  const emptyLedger = { pending_me: [], waiting_other: [], done_today: [], life: [], snoozed: [] }
  const [ledger, notifications, briefings, rules, sessions, feed, stop, harness, approvals, specs, routines, results, memory, memoryStatus, runtimes, pages, taskCanvas, outboundMode] =
    await Promise.all([
      settle(core.get('/api/ledger'), emptyLedger),
      settle(core.get('/api/notifications'), { items: [] }),
      settle(core.get('/api/briefings'), { windows: [] }),
      settle(core.get('/api/rules'), { items: [] }),
      settle(core.get('/api/sessions'), { sessions: [] }),
      settle(core.get('/api/account/feed'), { sources: [] }),
      settle(core.get('/api/stop'), null),
      settle(core.get('/api/harness/runs'), { runs: [], sessions: [], specs: [] }),
      settle(core.get('/api/harness/approvals'), { approvals: [] }),
      settle(core.get('/api/harness/specs'), null),
      settle(core.get('/api/routines'), null),
      settle(core.get('/api/routines/results'), null),
      settle(core.get('/api/memory'), { items: [] }),
      settle(core.get('/api/memory/status'), null),
      settle(probe(core), { runtimes: {}, providers: {} }),
      connection.mode === 'local' ? settle(core.get('/api/brain/pages'), { items: [] }) : null,
      settle(core.get('/api/canvas'), null),
      settle(core.get('/api/outbound/mode'), null),
    ])
  const notificationItems = notifications.value.items ?? []
  const knowledge = await knowledgeFor(core, Array.isArray(notificationItems) ? notificationItems : [])
  const index = indexSessions(sessions.value.sessions)
  if (openedRun && !harness.value.runs.some(r => r.runId === openedRun.run.runId) &&
      index.records.some(s => s.kind === 'worktree' && s.owner === openedRun.run.owner && s.runIds?.includes(openedRun.run.runId))) {
    harness.value = {
      ...harness.value, runs: [...harness.value.runs, openedRun.run], sessions: [...harness.value.sessions, ...openedRun.sessions],
    }
  }
  const roster = specs.value?.specs ?? harness.value.specs ?? []
  const chiefs = index.records.filter(row => row.kind === 'superagent')
  const room = chiefs.length === 1 ? chiefs[0] : null
  const owner = typeof room?.owner === 'string' && room.owner.trim() && room.id &&
    index.records.every(row => row.owner === room.owner) && (!stop.ok || stop.value?.owner === room.owner)
    ? room.owner : null
  const local = localState(owner, connection.mode).read()
  const runtime = buildRuntimeView({
    probe: runtimes.value, harness: harness.value, approvals: approvals.value.approvals ?? [],
    specs: roster, local,
    chiefSpecId: room?.specId,
    unlisted: new Set(index.records.filter(s => s.listed === false).map(s => s.specId)),
    assistantIds: new Set(index.records.filter(s => s.kind === 'assistant').map(s => s.specId)),
  })
  const raw = {
    owner,
    coreUrl: connection.mode === 'local' ? 'http://127.0.0.1:8766' : location.origin,
    fetchedAt: Date.now(),
    ledgerAvailable: ledger.ok,
    ledger: { ...emptyLedger, ...ledger.value },
    notifications: Array.isArray(notificationItems) ? notificationItems : [],
    knowledge,
    briefings: briefings.value.windows ?? [],
    routines: routines.value?.items ?? null,
    results: results.value?.items ?? null,
    nextBriefingAt: results.value?.nextBriefingAt,
    rules: rules.value.items ?? [],
    sessions: index,
    memoryAvailable: memory.ok,
    pagesAvailable: pages?.ok,
    pages: pages?.value?.items ?? [],
    people: pages?.value?.people ?? [],
    known: pages?.value?.known ?? [],
    feedSources: feed.value.sources ?? [],
    stop: stop.ok && typeof stop.value?.stopped === 'boolean' && stop.value.stopped === stop.value.on
      && index.records.every(row => row.owner === stop.value.owner) ? stop.value : null,
    harness: { runs: harness.value.runs ?? [], sessions: harness.value.sessions ?? [] },
    defaultAgent: runtime.runtimes.find(r => !r.hidden && r.auth === 'ok')?.id ?? null,
  }
  const desk = buildDeskSnapshot(raw, local)
  for (const session of runtime.sessions) {
    const ep = desk.episodes.find(e => e.primaryId === session.originRef)
    session.episodeId = ep?.id ?? null
    session.episodeTitle = ep?.title ?? null
  }
  const me = buildMeView({
    memory: memory.value.items ?? [], memoryStatus: memoryStatus.value,
    profile: local.profile,
  })
  const [workspace, messages] = await Promise.all([
    buildWorkspace({ core, connection, runtime, me, desk, specs: roster, raw }),
    chiefMessages(core, owner && room),
  ])
  workspace.chief.messages = messages
  workspace.chief.scope = owner && JSON.stringify([connection.mode, raw.coreUrl, owner, room.id])
  return {
    ...desk, runtime, me, workspace: { ...workspace, sessionsAvailable: sessions.ok },
    taskCanvas: taskCanvas?.value ?? null,
    outboundMode: outboundMode?.value ?? null,
    harnessTasks: harness.value.tasks ?? [],
    agents: runtime.runtimes.map(r => ({ id: r.id, name: r.name, role: r.authHint || r.version || 'ACP', preset: r.preset, img: r.preset === 'custom' ? 'supamec' : r.preset })),
    agentLogs: agentLogsOf(runtime, desk.episodes),
    connection: { mode: connection.mode },
    /** Which writes this caller may make, mirroring core/remote/route-policy.ts for paired devices. */
    can: connection.mode === 'local'
      ? { send: true, chief: messages !== null, harness: true, specs: true, sessions: sessions.ok, routines: true, memory: true, rules: true, stop: true }
      : { send: true, chief: messages !== null, harness: true, specs: false, sessions: false, routines: false, memory: true, rules: true, stop: true },
  }
}
