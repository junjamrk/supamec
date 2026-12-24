import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { createModelRouter } from '../model/router.ts'
import type { ProviderConnections } from '../model/provider-connections.ts'
import { UsageLedger } from '../model/usage.ts'
import { askReadingAgent } from '../reading/agent-structured.ts'
import { ReadingModels } from '../reading/models.ts'
import type { ProgramDirectory } from '../runtime/programs.ts'
import { runStructuredRubricDecision } from '../runtime/warm-acp-decisions.ts'
import { Store } from '../storage/store.ts'
import { script, type StubLogEntry, type StubStep } from './acp-daemon-fixture.ts'

const agentPath = fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))

/** The owner's chosen reader is a signed-in program. Its single-run command fails, so an answer proves the resident one gave it. */
function reader(t: TestContext, oneShot = '/usr/bin/false', readable = true, agentArgs = [agentPath]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'resident-')))
  const log = join(dir, 'stub.log')
  const store = new Store(':memory:')
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'owner', now: () => Date.now() })
  const models = new ReadingModels({
    ledger,
    connections: { selection: () => readable ? { kind: 'program', id: 'claude-code', model: '' } : undefined } as unknown as ProviderConnections,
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
  /** The first question starts the agent and is answered by a single run; this waits until the agent is up. */
  const started = async () => {
    await ask()
    const opened = () => entries().filter(e => e.session).length
    for (const before = opened(); opened() === before;) await new Promise(resolve => setTimeout(resolve, 20))
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return { models, ledger, ask, entries, started }
}
const yes: StubStep = { op: 'reply', text: '```json\n{"ok":true}\n```' }

it('judgements share one running agent, and none sees another one\'s text', async t => {
  const { ask, entries, ledger, started } = reader(t)
  await started()
  for (let i = 0; i < 3; i++) {
    const result = await ask(yes)
    assert.equal(result.status, 'answered', JSON.stringify(result))
    assert.deepEqual(result.status === 'answered' && result.answers, { ok: true })
  }
  const log = entries()
  assert.equal(new Set(log.map(e => e.pid)).size, 1, 'one process')
  const prompts = log.filter(e => e.prompt)
  assert.equal(new Set(prompts.map(e => e.on)).size, 3, 'a session each')
  const { disallowedTools: _, ...options } = log.find(e => e.session)!.meta!.claudeCode.options
  assert.deepEqual(options, { tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, title: 'Reading' })
  assert.equal(log.find(e => e.session)!.meta!.codex.ephemeral, true)
  const rows = ledger.report({ days: '1' }).items
  assert.equal(rows.length, 4, 'each judgement is metered once, the first one included')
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

const decision = {
  owner: 'owner',
  spec: {
    specId: 's', purpose: 'wake_filter' as const, rubricVersion: '1',
    questions: { urgent: { kind: 'boolean' as const, criteria: { yes: 'blocked', no: 'not blocked' }, requireEvidenceQuote: 'when_yes' as const } },
    items: [{ itemId: 'm1', sourceRef: 'ref:m1', text: 'I am waiting on you', trusted: false }],
    // Rules reach the agent as written, so the script goes here.
    ownerRules: [{ ruleId: 'r1', scope: 'global' as const, text: script({ op: 'reply', text: JSON.stringify({
      answersByItem: { m1: { urgent: { kind: 'boolean', value: true, citations: [{ itemId: 'm1', quote: 'waiting on you' }] } } },
    }) }) }],
  },
}

it('a typed decision runs on the signed-in agent, with no provider key', async t => {
  const { models, started } = reader(t)
  await started()
  const router = createModelRouter({ role: 'triage', hasSecret: () => false, askAgent: request => askReadingAgent(models, request) })
  const result = await runStructuredRubricDecision(router, Date.now, decision)
  assert.equal(result.answersByItem.m1?.urgent.kind === 'boolean' && result.answersByItem.m1.urgent.value, true)
  assert.equal(result.modelId, 'claude-code')
})

it('a typed decision says so when no agent can run', async t => {
  const { models } = reader(t, undefined, false)
  const router = createModelRouter({ role: 'triage', hasSecret: () => false, askAgent: request => askReadingAgent(models, request) })
  await assert.rejects(() => runStructuredRubricDecision(router, Date.now, decision), /No agent can answer this decision/u)
})

it('an agent that starts but never answers holds up no judgement', async t => {
  const { models } = reader(t, fileURLToPath(new URL('./one-shot-stub.sh', import.meta.url)), true, ['-e', 'setInterval(() => {}, 1000)'])
  for (let i = 0; i < 2; i++) {
    const began = performance.now()
    const result = await models.extract({
      purpose: 'chat_triage', stage: 'digest', instruction: 'x', evidence: ['hi'], output: z.object({ ok: z.boolean() }).strict(), tokens: 100,
    }, { sensitivity: 'normal' })
    assert.equal(result.status, 'answered', JSON.stringify(result))
    assert.ok(performance.now() - began < 5_000)
  }
})
