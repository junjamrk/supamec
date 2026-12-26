import { it } from 'node:test'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { piUsesClaudeSubscription } from '../runtime/programs/pi.ts'

it('a missing legacy connection is never silently replaced by a connected agent', async t => {
  const d = await bootAcpDaemon(t)
  const harness = d.daemon.harness()!
  assert.equal(harness.canLaunchRuntime('acp:provider:removed'), false)
  assert.equal(harness.canLaunchRuntime('acp:missing'), false)
  const specs = harness.store
  const chief = specs.getAgentSpec(chiefSpecId(OWNER))!
  for (const saved of [
    { runtimeId: 'provider:removed', model: 'm' },
    { runtimeId: 'internal', model: 'removed:m' },
    { runtimeId: 'internal', model: '' },
  ]) {
    specs.upsertAgentSpec({ ...chief, ...saved })
    assert.equal((await d.ask('words for the missing agent')).status, 409)
    assert.equal((await d.api('GET', '/api/models/connections')).body.thinking, null)
  }
  assert.equal(d.log().filter(row => row.prompt).length, 0)
  await d.patchChief({ runtime_id: 'acp:stub', model: '' })
  assert.equal((await d.ask(script({ op: 'reply', text: 'connected' }))).body.answer, 'connected')
  const prompts = d.log().filter(row => row.prompt)
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(prompts[0]!.prompt!, /words for the missing agent/)
})

it('Pi never answers on a Claude subscription, also when no model is named', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-home-'))
  const agentDir = join(home, '.pi', 'agent')
  mkdirSync(agentDir, { recursive: true })
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = previous; rmSync(home, { recursive: true, force: true }) })
  const write = (name: string, value: unknown) => writeFileSync(join(agentDir, name), JSON.stringify(value))

  assert.equal(piUsesClaudeSubscription(), false, 'not signed in to Claude')
  write('auth.json', { anthropic: { type: 'api_key', key: 'k' } })
  assert.equal(piUsesClaudeSubscription('anthropic/claude-x'), false, 'an API key is the owner\'s to use anywhere')
  write('auth.json', { anthropic: { type: 'oauth', access: 'x' }, 'openai-codex': { type: 'oauth', access: 'y' } })
  assert.equal(piUsesClaudeSubscription(), true)
  assert.equal(piUsesClaudeSubscription('openai-codex/gpt-5'), false)
  write('settings.json', { defaultProvider: 'openai-codex' })
  assert.equal(piUsesClaudeSubscription(), false)
  assert.equal(piUsesClaudeSubscription('anthropic/claude-x'), true)

  let launched = false
  const adapter = new AcpRuntimeAdapter({
    id: 'acp:pi', command: process.execPath, refuseModel: piUsesClaudeSubscription,
    spawnFn: () => { launched = true; throw new Error('should not launch') },
  })
  await assert.rejects(() => adapter.start({
    sessionId: 's', runId: 'r', cwd: home, prompt: 'hi', sandboxTier: 'seatbelt_ro', model: 'anthropic/claude-x',
  }), /only in Claude Code/u)
  assert.equal(launched, false)
})
