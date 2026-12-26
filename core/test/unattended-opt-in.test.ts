import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { BootCoreOptions } from '../bootstrap/main-config.ts'
import { VirtualClock } from '../clock.ts'
import { chiefSpecId, seedChiefSpec } from '../harness/chief-spec.ts'
import type { ProviderAccess } from '../model/provider-access.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import type { ProgramDirectory } from '../runtime/programs.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting for ' + what)
}

const optIn = (d: Daemon, programId: string, enabled: boolean) =>
  d.api('PUT', '/api/models/connections/subscriptions', { programId, enabled, acknowledged: true })

/** A chief on a program the product knows as a subscription, and an assistant it can send out. */
async function subscriptionChief(t: TestContext, options: BootCoreOptions = {}) {
  const d = await bootAcpDaemon(t, options)
  await d.patchChief({ runtime_id: 'acp:gemini' })
  const made = await d.api('POST', '/api/harness/specs', {
    spec_id: 'researcher', name: 'Researcher', role: 'assistant', runtime_id: 'acp:stub', model: '', workspace_permission: 'read_only',
  })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  return d
}

const dispatch = script({ op: 'call', name: 'invoke_subagent', args: { specId: 'researcher', prompt: 'look into it' } })
const wakeups = (d: Daemon) => d.log().filter(e => e.prompt?.includes('Wakeup')).length

it('a chief on a subscription is not woken for finished work until the owner enables it; the result still arrives', async t => {
  const d = await subscriptionChief(t)
  await d.ask(dispatch)
  const posted = await until(async () => (await d.conversation()).find(text => text.includes('Researcher')), 'the assistant result')
  assert.match(posted, /stub answer/u)
  assert.equal(wakeups(d), 0, 'the subscription was not used')

  assert.equal((await optIn(d, 'gemini', true)).status, 200)
  await d.ask(dispatch)
  await until(() => wakeups(d) === 1, 'the chief to be woken')
})

for (const assistant of [false, true]) it((assistant ? 'an assistant following Mec' : 'Mec') +
  ' runs scheduled work on a subscription only after opt-in, while "run now" always works', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const clock = new VirtualClock('2026-12-24T08:00:00Z')
  const d = await subscriptionChief(t, { clock })
  if (assistant) {
    assert.equal((await d.api('PATCH', '/api/harness/specs/researcher', { runtime_id: 'default' })).status, 200)
  }
  const created = await d.api('POST', '/api/routines', {
    title: 'Morning check', agentSpecId: assistant ? 'researcher' : chiefSpecId(OWNER), kind: 'cron', scheduleExpr: '0 9 * * *', match: { timeZone: 'UTC' },
    plan: { instructions: 'scheduled words', runsIn: { kind: 'new' }, resultsTo: { session: true, briefing: false }, origin: 'owner' },
  })
  const id = created.body.routine?.routineId
  assert.ok(id, JSON.stringify(created.body))
  const ran = () => d.log().filter(e => e.prompt?.includes('scheduled words')).length

  const manual = await d.api('POST', `/api/routines/${id}/run`, {})
  assert.equal(manual.status, 200, JSON.stringify(manual.body))
  assert.equal(ran(), 1)

  /** Lets the clock reach nine and the scheduler's own timer fire. */
  const nine = async (day: number) => {
    const at = Date.parse(`2026-12-${day}T09:00:05Z`)
    await clock.advanceBy(at - clock.now().getTime())
    t.mock.timers.tick(60_000)
    return until(async () => {
      const { items } = (await d.api('GET', `/api/routines/${id}/runs`)).body
      return items.find((run: { startedAt: number; state: string }) => run.startedAt >= at && run.state !== 'running')
    }, 'the scheduled run')
  }
  const refused = await nine(24)
  assert.equal(refused.state, 'failed')
  assert.match(refused.reason, /not enabled for unattended work/u)
  assert.equal(ran(), 1)
  await optIn(d, 'gemini', true)
  assert.equal((await nine(25)).state, 'completed')
  assert.equal(ran(), 2)
})

it('private messages are read only by a source the owner chose or a saved key, never by an unasked subscription', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opt-in-'))
  const store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  seedChiefSpec(store.harness, OWNER, '', 1)
  store.context.services.programs = {
    list: () => ['antigravity', 'codex', 'pi'].map(id => ({ id, state: 'ready', canRead: true, ...(id === 'pi' ? { canChief: false } : {}) })),
    reader: () => ({}), keyReader: () => ({}),
  } as unknown as ProgramDirectory
  const access = { account: () => 'a'.repeat(64), has: () => true, get: () => undefined, change: () => {} } as unknown as ProviderAccess
  const connections = new ProviderConnections({ store, owner: OWNER, stateDir: dir, access, now: () => 1 })
  const antigravity = { kind: 'program', id: 'antigravity', model: '' } as const

  assert.equal(connections.selection('reading'), undefined, 'an installed Antigravity was never enabled')
  assert.throws(() => connections.assign({ purpose: 'reading', selected: antigravity }), /subscription_notice/u)
  connections.assign({ purpose: 'reading', selected: antigravity, subscriptionAcknowledged: true })
  assert.deepEqual(connections.selection('reading'), antigravity)

  // Pi answers without tools on a subscription, so it cannot be the chief.
  assert.throws(() => connections.assign({ purpose: 'thinking', selected: { kind: 'program', id: 'pi', model: '' } }), /program_cannot_chief/u)

  const save = (name: string, port: number) =>
    connections.save({ name, baseUrl: `http://127.0.0.1:${port}/v1`, wireApi: 'chat', models: ['m'], defaultModel: 'm' })
  const a = save('a', 1)
  save('b', 2)
  connections.assign({ purpose: 'reading', selected: null })
  assert.equal(connections.selection('reading'), undefined, 'cleared stays cleared, with keys saved and a subscription enabled')

  connections.assign({ purpose: 'reading', selected: { kind: 'provider', id: a.id, model: 'm' } })
  connections.remove(a.id, a.revision)
  assert.equal(connections.selection('reading'), undefined, 'another key does not take over from the one the owner chose')
})
