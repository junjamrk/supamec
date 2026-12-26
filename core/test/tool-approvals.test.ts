import assert from 'node:assert/strict'
import { it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { bootAcpDaemon, script } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

/** The chief calls a tool that asks by default. Returns whether the owner was asked. */
async function callTool(d: Daemon, decision: 'approve_once' | 'always_allow_rule' | 'deny') {
  let answered = false, asked = false
  const turn = d.ask(script({ op: 'call', name: 'research_watch', args: { action: 'list' } })).finally(() => { answered = true })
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
