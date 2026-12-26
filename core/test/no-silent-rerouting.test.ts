import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { piUsesClaudeSubscription } from '../runtime/programs/pi.ts'
import { bootAcpDaemon } from './acp-daemon-fixture.ts'

/** A model server that is out of quota, or answers and counts what it was sent. */
async function provider(t: TestContext, exhausted: boolean) {
  let requests = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      requests++
      if (exhausted) return void res.writeHead(429, { 'retry-after': '0' }).end()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'answered' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }))
    })
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, get requests() { return requests } }
}

it('content goes to another saved provider on quota only when the owner paired the two', async t => {
  const [first, second] = [await provider(t, true), await provider(t, false)]
  const d = await bootAcpDaemon(t)
  const save = async (name: string, baseUrl: string) =>
    (await d.api('POST', '/api/models/connections', { name, baseUrl, wireApi: 'chat', models: ['m'], defaultModel: 'm' })).body
  const a = await save('a', first.url)
  const b = await save('b', second.url)
  await d.api('PUT', '/api/models/connections/uses', { purpose: 'thinking', selected: { kind: 'provider', id: a.id, model: 'm' } })
  const turn = () => d.daemon.roleRouters.chief.turn({
    instructions: '', messages: [{ role: 'user', content: 'private words' }], tools: [], sensitivity: 'normal',
  })

  await assert.rejects(turn)
  assert.equal(second.requests, 0, 'the other provider never saw it')

  const { id, revision, keyStored, local, agent, ...details } = a
  const paired = await d.api('PUT', `/api/models/connections/${id}`, { ...details, revision, quotaFallback: b.id })
  assert.equal(paired.status, 200, JSON.stringify(paired.body))
  assert.equal((await turn()).text, 'answered')
  assert.equal(second.requests, 1)
  void [keyStored, local, agent]

  // Forgetting the fallback ends the pair.
  assert.equal((await d.api('DELETE', `/api/models/connections/${b.id}?revision=${b.revision}`)).status, 200)
  const { providers } = (await d.api('GET', '/api/models/connections')).body
  assert.equal(providers[0].quotaFallback, undefined)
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
