// macOS, Node 24+. Run with node scripts/session-model/verify-catalog.mjs. No external server or credentials.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

const ids = ['build-watch', 'ci-triage', 'ci-repair', 'commitment-audit']
const protocol = 'supamec.events.v1'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const hex = /^[a-f0-9]{64}$/

// Only fixed check labels and HTTP status codes may reach the terminal.
class Failure extends Error {}
function check(condition, label) {
  if (!condition) throw new Failure(label)
}
function same(actual, expected, label) {
  check(isDeepStrictEqual(actual, expected), label)
}

function localPath(root, path) {
  check(path.startsWith(root + sep) && resolve(path) === path && realpathSync(path) === path, 'unsafe path')
  return path
}

async function withDemo(host, run) {
  check(process.platform === 'darwin', 'requires macOS sandbox-exec')
  process.umask(0o077)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vc-')))
  const controller = new AbortController()
  const stop = () => controller.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) process.on(signal, stop)
  let child, closed, code
  const arithmetic = []
  try {
    child = spawn(process.execPath, [
      '--import', new URL('./catalog-fixture.mjs', import.meta.url).href,
      join(import.meta.dirname, 'demo.mjs'), '--verify-catalog',
    ], {
      cwd: root, env: { HOME: root, TMPDIR: root, PATH: '', MEC_NETWORK_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
    })
    closed = new Promise(resolve => child.once('close', code => { stop(); resolve(code) }))
    child.on('error', stop)
    child.on('message', result => arithmetic.push(result))
    const lines = createInterface({ input: child.stdout })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    const [line] = await once(lines, 'line', { signal })
    const { core, web, stateDir } = JSON.parse(line)
    const loopback = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/
    check(loopback.test(web) && loopback.test(core) && core !== web, 'unsafe demo address')
    localPath(root, stateDir)
    check(dirname(dirname(stateDir)) === root && basename(stateDir) === 'state', 'unexpected demo state')
    const dbPath = localPath(stateDir, join(stateDir, 'super-agent.sqlite'))
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 })
    try {
      async function request(path, body, producer, status = 200) {
        const base = producer ? core : web + '/core'
        const outgoing = httpRequest(base + '/api/' + path, {
          method: body ? 'POST' : 'GET', agent: false,
          headers: { 'content-type': 'application/json', ...(producer && { 'x-mec-producer': producer }) },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        })
        const ready = once(outgoing, 'response')
        outgoing.end(JSON.stringify(body))
        const [response] = await ready
        let data = ''
        for await (const chunk of response.setEncoding('utf8')) data += chunk
        check(response.statusCode === status, 'unexpected HTTP ' + response.statusCode)
        return JSON.parse(data)
      }
      await run(Object.assign(host, { db, request, stateDir }))
      host.stage = 'demo shutdown'
    } finally {
      db.close()
    }
  } finally {
    if (child) {
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      code = await closed
      clearTimeout(timer)
    }
    for (const signal of signals) process.off(signal, stop)
    rmSync(root, { recursive: true, force: true })
  }
  check(code === 0, 'demo did not stop cleanly')
  host.stage = 'macOS sandbox-exec results'
  same(arithmetic, [
    { operator: '-', code: 0, stdout: '[["number",5],["number",-9]]' },
    { operator: '*', code: 0, stdout: '[["number",36],["number",-14]]' },
    { operator: '+', code: 0, stdout: '[["number",13],["number",5]]' },
  ], 'missing or incorrect sandbox output')
  console.log('sandbox-exec verified. Subtraction returned [5,-9], multiplication [36,-14] and addition [13,5].')
}

async function install(host, id) {
  const { request } = host
  host.stage = id + ' install'
  const market = await request('apps')
  const offered = market.items.find(app => app.id === id)
  check(offered && !offered.installed && hex.test(offered.digest), 'expected a fresh bundled app')
  check(offered.trust === 'data', 'expected a data-only scenario')
  const approval = { digest: offered.digest }
  const installed = await request('apps/' + id + '/install', approval)
  const app = installed.items.find(item => item.id === id)
  check(app.installed && app.enabled && app.active && app.installedDigest === offered.digest &&
    app.digest === offered.digest && app.version === offered.version, 'installation did not activate the approved digest')
  host.stage = id + ' producer'
  const grant = await request('apps/' + id + '/producer', approval)
  check(!grant.revoked && grant.id === id && grant.digest === app.digest && hex.test(grant.token), 'producer grant')
  const events = 'app-events/' + id + '/'
  return { app, publish: (action, body, status) => request(events + action, { protocol, ...body }, grant.token, status) }
}

async function appSessions(host, apps) {
  const { request } = host
  host.stage = 'app sessions'
  const { sessions } = await request('sessions')
  const visible = sessions.filter(s => s.kind === 'app' && ids.includes(s.packId))
  same(visible.map(s => s.packId).sort(), apps.map(a => a.id).sort(), 'one session per active app')
  for (const session of visible) {
    const app = apps.find(a => a.id === session.packId)
    check(session.title === app.name && session.surface, 'app session display')
  }
  return visible.map(s => s.id).sort()
}

function results(db, app, eventId, signal, status, expected) {
  const row = db.prepare('SELECT * FROM app_observations WHERE event_id=?').get(eventId)
  check(row.status === status && row.grant_version === app.digest && row.subject === signal.subject,
    'receipt and stored grant disagree')
  same(JSON.parse(row.payload), signal, 'stored observation')
  const progress = JSON.parse(row.progress)
  const agents = Object.keys(expected)
  same(Object.keys(progress.results).sort(), [...agents].sort(), 'triggered agents')
  const workers = db.prepare(`
    SELECT d.run_id, d.session_id, a.name, b.body FROM delegation_records d
    JOIN runs r ON r.run_id=d.run_id AND r.origin_ref=d.logical_event_key AND r.owner=d.owner
    JOIN sessions s ON s.session_id=d.session_id AND s.run_id=r.run_id AND s.agent_spec_id=d.agent_spec_id
    JOIN agent_specs a ON a.spec_id=d.agent_spec_id AND a.owner=d.owner
    JOIN board_messages b ON b.run_id=r.run_id AND b.from_session_id=s.session_id AND b.topic='result'
    WHERE d.logical_event_key=? AND d.owner=? AND d.source_id=? AND d.source_revision=?
      AND d.lifecycle_state='execution_finished' AND s.runtime_id='internal'
  `).all(eventId, row.owner, row.source, signal.revision)
  check(workers.length === agents.length && new Set(workers.map(w => w.run_id)).size === agents.length,
    'missing or duplicate worker results')
  const outputs = {}
  for (const id of agents) {
    const { runId, sessionId, body } = progress.results[id]
    const worker = workers.find(w => w.run_id === runId && w.session_id === sessionId)
    check(worker && worker.name === app.agents.find(a => a.id === id)?.name && worker.body === body, 'worker attribution')
    outputs[id] = JSON.parse(worker.body)
  }
  same(outputs, expected, 'worker output')
  return { eventId, progress, outputs }
}

async function observe(host, entry, signal, status, expected) {
  const { app, publish } = entry
  host.stage = app.id + ' publish'
  const { subject, revision } = signal
  const receipt = await publish('publish', { signal })
  const { eventId } = receipt
  check(receipt.persisted && receipt.protocol === protocol && receipt.digest === app.digest &&
    receipt.version === app.version && eventId, 'publish receipt')
  host.stage = app.id + ' trigger'
  const deadline = Date.now() + 15_000
  for (;;) {
    const current = await publish('receipt', { subject, revision })
    check(current.eventId === eventId && current.digest === app.digest, 'receipt identity')
    if (current.status === status) break
    if (current.status === 'failed' && app.id === 'ci-repair') {
      const row = host.db.prepare('SELECT progress FROM app_observations WHERE event_id=?').get(eventId)
      const error = JSON.parse(row.progress).error ?? ''
      if (error.includes('nested sandbox_apply Operation not permitted')) {
        throw new Failure('macOS denied nested sandbox_apply (Operation not permitted)')
      }
      if (error.includes('EPERM')) throw new Failure('sandbox-exec launch denied (EPERM)')
      if (error.includes('Sandbox execution failed')) throw new Failure('sandbox-exec returned a failure')
      throw new Failure('unexpected sandbox request or workflow failure')
    }
    check(['pending', 'running'].includes(current.status), 'unexpected terminal status')
    check(Date.now() < deadline, 'trigger timed out')
    await wait(50)
  }
  host.stage = app.id + ' results'
  const observed = results(host.db, app, eventId, signal, status, expected)
  const activity = await host.request('apps/' + app.id + '/activity')
  const item = activity.items.find(i => i.id === eventId)
  check(activity.digest === app.digest && item?.status === status && !activity.health.error, 'activity status')
  same(item.progress.results, observed.progress.results, 'activity and board disagree')
  const session = (await host.request('sessions')).sessions.find(s => s.packId === app.id)
  const detail = await host.request('sessions/' + encodeURIComponent(session.id))
  const displayed = detail.messages.find(message => message.id === eventId)
  check(session.surface === 'builtin:feed' && displayed?.text.includes(signal.title), 'missing observation in session')
  for (const { runId, body } of Object.values(observed.progress.results)) {
    check(session.runIds.includes(runId) && displayed.text.includes(body), 'worker result absent from session')
  }
  console.log(app.id, 'session', session.surface, status, 'verified outputs:', Object.keys(expected).join(', ') || 'none')
  const replay = await publish('publish', { signal })
  check(replay.eventId === eventId && replay.status === status, 'duplicate delivery')
  return observed
}

function signal(subject, revision, fields, ago = 0) {
  return { subject, revision, observedAt: new Date(Date.now() - ago).toISOString(), title: subject, fields }
}

async function feedback(host, entry, input, eventId, reference, version, expectedDecision) {
  const { app, publish } = entry
  host.stage = app.id + ' evidence'
  const receipt = await publish('receipt', { subject: input.subject, revision: input.revision })
  check(receipt.eventId === eventId && receipt.status === 'verified' &&
    receipt.evidenceId === sha(JSON.stringify([eventId, reference, version])), 'evidence receipt')
  const row = host.db.prepare('SELECT o.status, o.progress, d.decision, d.outcome_json FROM app_observations o ' +
    'JOIN decision_tasks d ON d.task_id=o.event_id AND d.owner=o.owner WHERE o.event_id=?').get(eventId)
  const { verifierId, evidence } = JSON.parse(row.outcome_json)
  const actual = app.workflow ? 'review' : 'hold'
  check(row.status === 'verified' && row.decision === actual &&
    verifierId === (app.workflow ? 'host-readback' : 'owner-review'), 'verification authority')
  same(JSON.parse(row.progress).feedback, {
    reference, version, passed: true, field: app.workflow ? 'verified' : 'recommendationMatched', value: true, expectedDecision,
  }, 'observation feedback')
  same(evidence, {
    kind: 'independent_read_back', taskId: eventId, reference, version, expectedDecision,
    actualDecision: actual, passed: actual === expectedDecision,
  }, 'decision evidence')
}

async function advisory(host, watch, triage) {
  const failed = { commit: 'c7249af', stage: 'unit', failed: true }
  const build = signal('build', 'run-2', { category: 'build', ...failed })
  const result = await observe(host, watch, build, 'completed', { triage: failed })
  console.log('build-watch completed. One build result matched the stored observation.')

  const green = signal('project', 'run-1', { category: 'test', failed: false, commit: 'a16cb42' }, 1000)
  const quiet = await observe(host, triage, green, 'completed', {})
  same(quiet.progress.skipped.sort(), ['check', 'diagnose'], 'successful build should skip both agents')
  const red = signal('project', 'run-2', { category: 'test', ...failed })
  const diagnosis = { commit: failed.commit, stage: failed.stage, previous: green.fields.commit }
  const { outputs, eventId } = await observe(host, triage, red, 'completed', {
    diagnose: diagnosis, check: { ...diagnosis, recommendation: 'hold' },
  })

  // The owner compares the recommendation with a different app's persisted result for the same commit.
  const independent = result.outputs.triage
  check(independent.commit === outputs.check.commit && independent.stage === outputs.check.stage, 'unrelated build')
  const expectedDecision = independent.failed ? 'hold' : 'review'
  const reference = result.eventId
  const version = sha(JSON.stringify(independent))
  const review = await host.request('apps/ci-triage/review', {
    operation: 'verify', eventId, digest: triage.app.digest, reference, version, expectedDecision,
    fields: { recommendationMatched: outputs.check.recommendation === expectedDecision },
  })
  check(review.eventId === eventId && review.status === 'verified', 'owner review')
  await feedback(host, triage, red, eventId, reference, version, expectedDecision)
  console.log('ci-triage verified. A passing build stayed quiet. Diagnosis and review matched the build evidence.')
}

async function workflow(host, entry, { category, data, agents, extension, expected, decision }) {
  const { app } = entry
  host.stage = app.id + ' local input'
  check(app.localExecutionAvailable && app.workflow?.capability === app.id, 'demo must enable the local workflow fixture')
  const dir = localPath(host.stateDir, app.localInputDir)
  const subject = app.id
  const file = join(dir, subject + '.json')
  const original = JSON.stringify({ subject, category, data }) + '\n'
  writeFileSync(file, original, { flag: 'wx', mode: 0o600 })
  const input = signal(subject, sha(original), { category })
  const { eventId } = await observe(host, entry, input, 'verified', agents)
  host.stage = app.id + ' published copy'
  const reference = subject + '.' + input.revision + '.verified.' + extension
  const copy = localPath(dir, join(dir, reference))
  check(lstatSync(copy).isFile() && lstatSync(file).isFile() && readFileSync(file, 'utf8') === original,
    'source changed or missing copy')
  const bytes = readFileSync(copy, 'utf8')
  same(extension === 'json' ? JSON.parse(bytes) : bytes, expected, 'verified copy contents')
  await feedback(host, entry, input, eventId, reference, sha(bytes), decision)
  console.log(app.id + ' verified. Both agents ran, the source stayed intact and the published copy matched its receipt.')
}

async function verify(host) {
  const { db, request } = host
  await appSessions(host, [])
  const entries = []
  for (const id of ids) entries.push(await install(host, id))
  const apps = entries.map(e => e.app)
  const before = await appSessions(host, apps)
  console.log('Installed all four bundled apps through Web. Four app sessions are visible.')
  const [watch, triage, repair, audit] = entries
  await advisory(host, watch, triage)
  const owner = 'session-demo-owner'
  const sent = { id: 'a', revision: 10, from: owner, to: 'colleague', title: 'Report', dueAt: '2027-01-10T09:00:00Z' }
  const waiting = { id: 'b', revision: 1, from: 'colleague', to: owner, title: 'Data', dueAt: '2027-01-08T09:00:00Z' }
  const old = { ...sent, revision: 2, title: 'Old report', dueAt: '2027-01-05T09:00:00Z' }
  const items = [{ id: 'b', revision: 1 }, { id: 'a', revision: 10 }]
  await workflow(host, audit, {
    category: 'ledger', data: { rows: [waiting, sent, old, waiting] },
    agents: { propose: { items }, review: { items: [...items].reverse() } },
    extension: 'json', decision: 'direct',
    expected: [{ ...sent, kind: 'commitment' }, { ...waiting, kind: 'waiting_for' }],
  })
  await workflow(host, repair, {
    category: 'arithmetic',
    data: {
      source: 'export default (a, b) => a - b\n',
      checks: [{ args: [9, 4], expected: 13 }, { args: [-2, 7], expected: 5 }],
    },
    agents: { propose: { replace: '*' }, review: { replace: '+' } },
    extension: 'mjs', decision: 'review', expected: 'export default (a, b) => a + b\n',
  })

  same(await appSessions(host, apps), before, 'app sessions changed with each run')
  host.stage = 'delivery totals'
  const counts = db.prepare(`
    WITH observed AS (SELECT event_id FROM app_observations WHERE grant_version IN (?,?,?,?))
    SELECT (SELECT count(*) FROM observed) observations,
      (SELECT count(*) FROM delegation_records WHERE logical_event_key IN observed) delegations,
      (SELECT count(*) FROM runs WHERE origin_ref IN observed) runs
  `).get(...apps.map(app => app.digest))
  check(counts.observations === 5 && counts.delegations === 7 && counts.runs === 7, 'missing or duplicate deliveries')
  for (const { app, publish } of entries) {
    host.stage = app.id + ' disable'
    const market = await request('apps/' + app.id + '/disable', { digest: app.digest })
    const disabled = market.items.find(item => item.id === app.id)
    check(disabled.installed && !disabled.enabled && !disabled.active && !disabled.producerEnabled, 'disabled app')
    const { subject, revision } = db.prepare(`
      SELECT subject, json_extract(payload,'$.revision') revision
      FROM app_observations WHERE grant_version=? ORDER BY observed_at DESC LIMIT 1
    `).get(app.digest)
    await publish('receipt', { subject, revision }, 403)
  }
  await appSessions(host, [])
}

async function verifyCatalog() {
  const host = { stage: 'demo startup' }
  try {
    await withDemo(host, verify)
    console.log('PASS. Five observations, seven runs, four retired apps and no active producer grants.')
  } catch (error) {
    const location = error.stack?.match(/verify-catalog\.mjs:(\d+)/)?.[1]
    const reason = error instanceof Failure ? error.message : 'check failed'
    console.error('FAIL at ' + host.stage + ' (line ' + (location ?? '?') + ') ' + reason)
    process.exitCode = 1
  }
}

await verifyCatalog()
