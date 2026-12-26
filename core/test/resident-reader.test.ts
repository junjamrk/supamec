import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ProviderConnections } from '../model/provider-connections.ts'
import { UsageLedger } from '../model/usage.ts'
import { ReadingModels } from '../reading/models.ts'
import type { ProgramDirectory } from '../runtime/programs.ts'
import { Store } from '../storage/store.ts'
import { script, type StubLogEntry, type StubStep } from './acp-daemon-fixture.ts'

const agentPath = fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))

const yes: StubStep = { op: 'reply', text: '```json\n{"ok":true}\n```' }

/** The owner's chosen reader is a signed-in program. Its single-run command fails, so an answer proves the resident one gave it. */
function reader(t: TestContext, oneShot = '/usr/bin/false', agentArgs = [agentPath]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'resident-')))
  const log = join(dir, 'stub.log')
  const store = new Store(':memory:')
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'owner', now: () => Date.now() })
  const models = new ReadingModels({
    ledger,
    connections: { selection: () => ({ kind: 'program', id: 'claude-code', model: '' }) } as unknown as ProviderConnections,
    programs: {
      list: () => [{ id: 'claude-code', state: 'ready', version: '1.0.0', canRead: true }],
      reader: () => ({ kind: 'claude', command: oneShot, args: [], schemaFlag: '--json-schema', modelFlag: '--model', searchPath: '/usr/bin:/bin' }),
      agent: () => ({ id: 'acp:claude-code', command: process.execPath, args: agentArgs, env: { STUB_LOG: log } }),
    } as unknown as ProgramDirectory,
  })
  t.after(() => { models.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const ask = (...steps: StubStep[]) => models.extract({
    purpose: 'chat_triage', stage: 'digest', instruction: script(...steps), evidence: ['hi'], output: z.object({ ok: z.boolean() }).strict(), tokens: 100,
  }, { sensitivity: 'normal' })
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as StubLogEntry) : []
  /** A question asked while the agent is still starting is answered by a single run, so this asks until the agent has taken one. */
  const started = async () => {
    const taken = () => entries().filter(e => e.prompt).length
    for (const before = taken(); taken() === before;) {
      await ask(yes)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  return { models, ask, entries, started }
}
it('judgements share one running agent, and none sees another one\'s text', async t => {
  const { ask, entries, started } = reader(t)
  await started()
  for (let i = 0; i < 3; i++) {
    const result = await ask(yes)
    assert.equal(result.status, 'answered', JSON.stringify(result))
    assert.deepEqual(result.status === 'answered' && result.answers, { ok: true })
  }
  const log = entries()
  assert.equal(new Set(log.map(e => e.pid)).size, 1, 'one process')
  const prompts = log.filter(e => e.prompt)
  assert.equal(prompts.length, 4)
  assert.equal(new Set(prompts.map(e => e.on)).size, 4, 'a session each')
  const { disallowedTools: _, ...options } = log.find(e => e.session)!.meta!.claudeCode.options
  assert.deepEqual(options, { tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, title: 'Reading' })
  assert.equal(log.find(e => e.session)!.meta!.codex.ephemeral, true)
})

it('when the running agent dies or answers badly, the program runs once instead', async t => {
  // This single-run command answers the way Claude Code prints its result.
  const { ask, entries, started } = reader(t, fileURLToPath(new URL('./one-shot-stub.sh', import.meta.url)))
  for (const step of [{ op: 'exit' }, { op: 'reply', text: 'not json' }] satisfies StubStep[]) {
    await started()
    const result = await ask(step)
    assert.equal(result.status, 'answered', JSON.stringify(result))
  }
  assert.equal((await ask(yes)).status, 'answered')
  assert.ok(new Set(entries().map(e => e.pid)).size >= 2, 'a dead agent was replaced')
})

it('an agent that starts but never answers holds up no judgement', async t => {
  const { models } = reader(t, fileURLToPath(new URL('./one-shot-stub.sh', import.meta.url)), ['-e', 'setInterval(() => {}, 1000)'])
  for (let i = 0; i < 2; i++) {
    const result = await models.extract({
      purpose: 'chat_triage', stage: 'digest', instruction: 'x', evidence: ['hi'], output: z.object({ ok: z.boolean() }).strict(), tokens: 100,
    }, { sensitivity: 'normal' })
    assert.equal(result.status, 'answered', JSON.stringify(result))
  }
})
