import assert from 'node:assert/strict'
import { it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootAcpDaemon, script, type StubStep } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

/** The chief calls a tool, by default one that asks. Returns whether the owner was asked. */
async function callTool(d: Daemon, decision: 'approve_once' | 'always_allow_rule' | 'deny', step: StubStep = { op: 'call', name: 'research_watch', args: { action: 'list' } }) {
  let answered = false, asked = false
  const turn = d.ask(script(step)).finally(() => { answered = true })
  while (!answered) {
    const [pending] = (await d.api('GET', '/api/harness/approvals')).body.approvals
    if (pending) {
      asked = true
      assert.equal((await d.api('POST', `/api/harness/approvals/${pending.approvalId}/resolve`, { decision })).status, 200)
    }
    await sleep(20)
  }
  await turn
  return asked
}

it('"always allow" ends the questions about that tool, also after a restart, and "allow once" does not', async t => {
  const first = await bootAcpDaemon(t)
  assert.equal(await callTool(first, 'approve_once'), true)
  assert.equal(await callTool(first, 'always_allow_rule'), true, 'one approval was not a standing one')
  assert.equal(await callTool(first, 'deny'), false)
  await first.stop()

  const second = await bootAcpDaemon(t, {}, first.state)
  assert.equal(await callTool(second, 'deny'), false)
  assert.equal(second.log().filter(entry => entry.call && !entry.isError).length, 4, 'every call ran')
})

it('"always allow" on a web page lasts for that tool on that site, and for nothing else', async t => {
  const d = await bootAcpDaemon(t)
  const open = (kind: string, input: Record<string, string>, decision: 'always_allow_rule' | 'deny' = 'deny') => callTool(d, decision, { op: 'native', kind, input })
  assert.equal(await open('fetch', { url: 'https://example.com/a' }, 'always_allow_rule'), true)
  assert.equal(await open('fetch', { url: 'https://example.com/b' }), false)
  assert.equal(await open('search', { url: 'https://example.com/a' }), true, 'another tool on that site')
  assert.equal(await open('fetch', { url: 'https://other.example/' }), true, 'that tool on another site')
  assert.equal(await open('fetch', { url: 'https://other.example/', targetUrl: 'https://example.com/a' }), true, 'another site beside the allowed one')
  assert.equal(await open('fetch', { query: 'example.com' }), true, 'that tool without a site')
})
