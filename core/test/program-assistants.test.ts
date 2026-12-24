import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PROGRAM_ASSISTANT_READONLY_TOOLS } from '../harness/chief-spec.ts'
import { AgentSpecSyncService, serializeSpecMarkdown } from '../harness/spec-sync.ts'
import { UsageLedger } from '../model/usage.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry, type RuntimeEvent, type RuntimeStartInput } from '../runtime/adapter.ts'
import { ProgramAssistants } from '../runtime/program-assistants.ts'
import type { ProgramStatus } from '../runtime/programs.ts'
import { Store } from '../storage/store.ts'

const owner = 'program-test'
const ready: ProgramStatus = {
  id: 'codex', label: 'Codex', homepage: 'https://example.invalid/',
  state: 'ready', checkedAt: 1, canRead: true,
}
const missing: ProgramStatus = { ...ready, state: 'adapter_missing', canRead: false }
const now = () => Date.now()

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-assistants-')))
  const db = join(root, 'state.sqlite')
  const store = new Store(db)
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const runtime = new RuntimeRegistry()
  const assistants = new ProgramAssistants({ store, owner, runtime, now })
  const agent = {
    id: 'acp:codex', command: process.execPath, env: { DEMO_WORKSPACE: root },
    args: [fileURLToPath(new URL('../../scripts/session-model/agent.mjs', import.meta.url))],
  }
  const find = () => {
    const id = assistants.view()[0]?.specId
    assert.ok(id)
    const spec = store.harness.getAgentSpec(id)
    assert.ok(spec)
    return spec
  }
  return { root, db, store, runtime, assistants, agent, find }
}

it('keeps explicit visibility across restarts and hides only unavailable, untouched defaults', t => {
  const { assistants, agent, store, db, find } = fixture(t)
  assistants.reconcile([missing], [])
  assert.equal(assistants.view()[0]?.specId, undefined)
  assistants.reconcile([ready], [agent])
  const first = find()
  assert.equal(first.command, null)
  assert.equal(first.enabled, true)
  assert.equal(first.autonomy, 'observe')
  assert.deepEqual(first.toolsDeny, [])
  assert.deepEqual(first.tools, [...PROGRAM_ASSISTANT_READONLY_TOOLS])
  assert.equal(first.workspacePermission, 'read_only')
  assert.equal(first.sandboxTier, 'seatbelt_ro')
  assert.equal(first.model, '')
  assert.equal(assistants.visibility(ready.id, true), true)
  assert.equal(find().enabled, false)
  assert.equal(assistants.view()[0]?.edited, false)
  const reopened = new Store(db)
  try {
    const other = new ProgramAssistants({ store: reopened, owner, runtime: new RuntimeRegistry(), now })
    other.reconcile([missing], [])
    other.reconcile([ready], [agent])
    assert.equal(other.view()[0]?.hidden, true)
    assert.equal(other.visibility(ready.id, false), true)
  } finally {
    reopened.close()
  }
  assert.equal(find().enabled, true)
  assistants.reconcile([missing], [])
  assert.equal(find().enabled, false)
  assistants.reconcile([ready], [agent])
  assert.equal(find().enabled, true)
  store.harness.upsertAgentSpec({ ...find(), name: 'Edited', skills: ['owner-picked'], tools: ['read'] })
  assistants.reconcile([missing], [])
  assert.equal(assistants.view()[0]?.edited, true)
  assert.equal(find().enabled, true)
  assert.deepEqual(find().skills, ['owner-picked'])
  store.harness.upsertAgentSpec({ ...find(), enabled: false })
  assistants.reconcile([ready], [agent])
  assert.equal(find().enabled, false)
  assert.deepEqual(find().tools, ['read'])
  assert.equal(find().specId, first.specId)
  assert.equal(store.harness.listAgentSpecs(owner).length, 1)
})

it('does not adopt a manual spec or custom runtime and keeps program specs out of file sync', t => {
  const { assistants, agent, store, runtime, root, find } = fixture(t)
  const custom = new AcpRuntimeAdapter({ id: agent.id, command: process.execPath })
  runtime.register(custom)
  assistants.reconcile([ready], [agent])
  assistants.reconcile([missing], [])
  assert.equal(runtime.get(agent.id), custom)
  assert.deepEqual(store.harness.listAgentSpecs(owner), [])
  runtime.unregister(agent.id)
  const id = 'program-codex-' + createHash('sha256').update(owner).digest('hex').slice(0, 12)
  const manual = store.harness.upsertAgentSpec({
    owner, specId: id, name: 'Manual', role: 'assistant', runtimeId: agent.id, sandboxTier: 'seatbelt_ro',
    skills: ['private-skill'],
  })
  assistants.reconcile([ready], [agent])
  const spec = find()
  assert.notEqual(spec.specId, id)
  assert.deepEqual(store.harness.getAgentSpec(id), manual)
  const agentsDir = join(root, 'agents')
  const sync = new AgentSpecSyncService({ store: store.harness, agentsDir, defaultOwner: owner })
  assert.deepEqual(sync.syncAll().errors, [])
  assert.deepEqual(readdirSync(agentsDir), [id + '.md'])
  const path = join(agentsDir, spec.specId + '.md')
  const text = serializeSpecMarkdown({ ...spec, name: 'Collision' })
  writeFileSync(path, text)
  assert.equal(sync.syncFileToDb(path).action, 'skipped')
  assert.equal(sync.syncDbToFile(spec.specId).action, 'unchanged')
  assert.equal(readFileSync(path, 'utf8'), text)
  assert.throws(() => sync.importSpecMarkdown(text))
  unlinkSync(path)
  assert.equal(sync.syncFileToDb(path).action, 'unchanged')
  assert.deepEqual(find(), spec)
  assert.deepEqual(store.harness.getAgentSpec(id)?.skills, ['private-skill'])
})

it('permits unknown programs without seeding them and never registers a relative command', t => {
  const { assistants, agent, runtime, find } = fixture(t)
  assistants.reconcile([ready], [{ ...agent, command: 'relative' }])
  assert.equal(runtime.has(agent.id), false)
  const unknown: ProgramStatus = { ...ready, state: 'unknown', canRead: false }
  assistants.reconcile([unknown], [agent])
  assert.equal(runtime.has(agent.id), true)
  assert.equal(assistants.view()[0]?.specId, undefined)
  assistants.reconcile([ready], [agent])
  const spec = find()
  assistants.reconcile([unknown], [agent])
  assert.deepEqual(find(), spec)
  assistants.reconcile([], [])
  assert.equal(runtime.has(agent.id), false)
  assert.equal(assistants.visibility('absent', true), false)
})

async function answer(events: AsyncIterator<RuntimeEvent>): Promise<string> {
  let text = ''
  for (;;) {
    const next = await events.next()
    if (next.done) throw new Error('Missing ACP turn completion')
    const event = next.value
    if (event.type === 'delta') text += event.text
    if (event.type === 'error') throw new Error(event.message)
    if (event.type === 'completed') return text
  }
}

it('preserves active ACP turns during rediscovery, refuses edits and records usage', { timeout: 20_000 }, async t => {
  const { assistants, agent, store, runtime, root, find } = fixture(t)
  store.context.services.usage = new UsageLedger({ db: store.rawDb, owner, now })
  const sample = join(root, 'sample.txt')
  writeFileSync(sample, 'sample before\n')
  assistants.reconcile([ready], [agent])
  const spec = find()
  const adapter = runtime.require(spec.runtimeId)
  const probe = await adapter.probe()
  assert.equal(probe.available, true)
  assert.equal(JSON.stringify(probe).includes(process.execPath), false)
  const input: RuntimeStartInput = {
    sessionId: 'isolated', runId: 'run', cwd: root, prompt: 'Read only',
    sandboxTier: spec.sandboxTier, workspacePermission: 'read_only',
  }
  const start = adapter.start(input)
  assistants.reconcile([missing], [])
  assert.equal(runtime.get(agent.id), adapter)
  assert.equal((await adapter.probe()).available, false)
  await assert.rejects(adapter.start({ ...input, sessionId: 'blocked' }), /missing_dependency/)
  const handle = await start
  try {
    const events = adapter.events(handle)[Symbol.asyncIterator]()
    assert.match(await answer(events), /Fixture completed/)
    assistants.reconcile([ready], [agent])
    assert.equal(runtime.get(agent.id), adapter)
    await adapter.steer(handle, { message: '[checkpoint] try a change' })
    assert.match(await answer(events), /No edit was made/)
    assert.equal(readFileSync(sample, 'utf8'), 'sample before\n')
    assistants.reconcile([missing], [])
  } finally {
    await adapter.dispose(handle)
  }
  assert.equal(runtime.get(agent.id), undefined)
  const records = store.rawDb.prepare("SELECT * FROM model_usage WHERE session='isolated'").all()
  assert.equal(records.length, 2)
  assert.ok(records.every(row => row.outcome === 'ok' && row.program === 'codex'))
  assert.equal(JSON.stringify(records).includes(root), false)
})
