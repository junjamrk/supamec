/**
 * One refresh of everything the desk renders, read from Core in parallel. Each read degrades on its
 * own: a route the caller may not use (a paired phone, see core/remote/route-policy.ts) or a feature
 * that is not configured leaves its part empty instead of failing the page.
 */
import { buildDeskSnapshot } from './desk-model.js'
import { buildMeView } from './me-model.js'
import { buildRuntimeView } from './runtime-model.js'
import { localState } from './local-state.js'

const PROBE_TTL_MS = 60_000
const TRANSCRIPT_SESSIONS = 6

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

/** Transcripts and working-tree diffs of the most recent sessions, live ones first. */
async function sessionDetails(core, sessions) {
  const recent = [...sessions].sort((a, b) => (b.state === 'stopped' ? 0 : 1) - (a.state === 'stopped' ? 0 : 1)).slice(0, TRANSCRIPT_SESSIONS)
  const read = async (s, part) => [s.sessionId, (await settle(core.get(`/api/harness/sessions/${encodeURIComponent(s.sessionId)}/${part}`), null)).value]
  const [transcripts, diffs] = await Promise.all([
    Promise.all(recent.map(s => read(s, 'transcript'))),
    Promise.all(recent.filter(s => s.worktreePath).map(s => read(s, 'diff'))),
  ])
  const present = entries => Object.fromEntries(entries.filter(([, v]) => v))
  return { transcripts: present(transcripts), diffs: present(diffs) }
}

const LOG_STATUS = { working: 'running', blocked: 'running', done: 'done', failed: 'stale' }

/** Per-runtime activity: its harness sessions, newest first. */
function agentLogsOf(runtime, episodes) {
  const logs = {}
  for (const s of [...runtime.sessions].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const last = s.turns.at(-1)
    ;(logs[s.runtimeId] ??= []).push({
      id: s.id, at: s.updatedAt, episodeId: episodes.find(ep => ep.primaryId === s.originRef)?.id ?? '', episodeTitle: s.title, status: LOG_STATUS[s.status] ?? 'idle',
      title: s.title, detail: last?.response || last?.prompt || '', boundRev: 1,
    })
  }
  return logs
}

export async function loadBootstrap(core, connection) {
  const emptyLedger = { pending_me: [], waiting_other: [], done_today: [], life: [], snoozed: [] }
  const [ledger, notifications, briefings, rules, chats, feed, stop, harness, approvals, specs, clues, routines, memory, memoryStatus, connectors, runtimes] =
    await Promise.all([
      settle(core.get('/api/ledger'), emptyLedger),
      settle(core.get('/api/notifications'), { items: [] }),
      settle(core.get('/api/briefings'), { windows: [] }),
      settle(core.get('/api/rules'), { items: [] }),
      settle(core.get('/api/account/chats'), { enabled: false, items: [] }),
      settle(core.get('/api/account/feed'), { sources: [] }),
      settle(core.get('/api/stop'), { stopped: false }),
      settle(core.get('/api/harness/runs'), { runs: [], sessions: [], specs: [] }),
      settle(core.get('/api/harness/approvals'), { approvals: [] }),
      settle(core.get('/api/harness/specs'), null),
      settle(core.get('/api/clues', { limit: 100 }), { clues: [] }),
      settle(core.get('/api/routines'), { items: [] }),
      settle(core.get('/api/memory'), { items: [] }),
      settle(core.get('/api/memory/status'), null),
      settle(core.get('/api/connectors'), { items: [] }),
      settle(probe(core), { runtimes: {}, providers: {} }),
    ])
  const notificationItems = notifications.value.items ?? []
  const [knowledge, { transcripts, diffs }] = await Promise.all([
    knowledgeFor(core, Array.isArray(notificationItems) ? notificationItems : []),
    sessionDetails(core, harness.value.sessions ?? []),
  ])
  const local = localState.read()
  const runtime = buildRuntimeView({
    probe: runtimes.value, harness: harness.value, approvals: approvals.value.approvals ?? [],
    specs: specs.value?.specs ?? harness.value.specs ?? [], transcripts, diffs, local,
  })
  const raw = {
    coreUrl: connection.mode === 'local' ? 'http://127.0.0.1:8766' : location.origin,
    fetchedAt: Date.now(),
    ledgerAvailable: ledger.ok,
    ledger: { ...emptyLedger, ...ledger.value },
    notifications: Array.isArray(notificationItems) ? notificationItems : [],
    knowledge,
    briefings: briefings.value.windows ?? [],
    rules: rules.value.items ?? [],
    chats: { enabled: false, items: [], ...chats.value },
    feedSources: feed.value.sources ?? [],
    stop: stop.value,
    harness: { runs: harness.value.runs ?? [], sessions: harness.value.sessions ?? [] },
    clues: clues.value.clues ?? [],
    defaultAgent: runtime.runtimes.find(r => r.auth === 'ok')?.id ?? null,
  }
  const desk = buildDeskSnapshot(raw, local)
  return {
    ...desk,
    runtime,
    me: buildMeView({
      routines: routines.value.items ?? [], memory: memory.value.items ?? [], memoryStatus: memoryStatus.value,
      connectors: connectors.value.items ?? [], profile: local.profile,
    }),
    agents: runtime.runtimes.map(r => ({ id: r.id, name: r.name, role: r.authHint || r.version || 'ACP', img: r.preset === 'custom' ? 'supamec' : r.preset })),
    agentLogs: agentLogsOf(runtime, desk.episodes),
    connection: { mode: connection.mode },
    /** Which writes this caller may make, mirroring core/remote/route-policy.ts for paired devices. */
    can: connection.mode === 'local'
      ? { send: true, chief: true, harness: true, specs: true, routines: true, memory: true, rules: true, stop: true }
      : { send: true, chief: true, harness: true, specs: false, routines: true, memory: true, rules: true, stop: true },
  }
}
