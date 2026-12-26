import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import { evaluate, parsePredicate } from '../rules/predicate.ts'
import { agentConversation } from './agent-conversation-fixture.ts'

interface Preview { proof: string, blocked: string | null, affected: { id: string, title: string }[] }
const contracts = { all: [{ field: 'title', op: 'contains', value: '合同' }] }

/** Four open matters from one conversation, two of them about contracts, and the rule calls a client makes. */
async function fourMatters(t: TestContext) {
  const { conversation, eventually, reading, api, url, request, daemon } = await agentConversation(t, { reply: null })
  const says = async (text: string) => {
    const event = conversation.say('peer', text)
    await eventually(() => !!reading(event)?.judged_at, text)
  }
  for (const text of ['周报模板用哪个？', '展厅报价看一下？', '合同签了吗？', '合同寄哪里？']) await says(text)
  const open = async () => Object.values(await api('/api/ledger') as Record<string, unknown>)
    .flatMap(group => Array.isArray(group) ? group as { id: string, conclusion: string }[] : [])
  const titles = async () => (await open()).map(item => item.conclusion).sort()
  const origin = (await open()).find(item => item.conclusion === '合同签了吗？')!.id
  const preview = async (predicate: unknown = contracts) => await api('/api/rules/dry-run', { body: { origin, predicate } }) as Preview
  const activate = async (seen: Preview, predicate: unknown = contracts) => (await request(`${url}/api/rules`, {
    method: 'POST', headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), origin, predicate, proof: seen.proof, acknowledged: seen.affected.map(item => item.id) }),
  })).status
  return { api, says, titles, preview, activate }
}

it('a rule the owner confirmed hides the matters it showed them and new ones like them, until it is switched off', async (t) => {
  const { api, says, titles, preview, activate } = await fourMatters(t)
  assert.equal((await titles()).length, 4)
  const seen = await preview()
  assert.deepEqual(seen.affected.map(item => item.title).sort(), ['合同寄哪里？', '合同签了吗？'])
  assert.equal((await titles()).length, 4, 'a preview hides nothing')

  assert.equal(await activate(seen), 200)
  await says('合同补一页？')
  await says('会议几点？')
  assert.deepEqual(await titles(), ['会议几点？', '周报模板用哪个？', '展厅报价看一下？'].sort())

  const { items: [rule] } = await api('/api/rules')
  await api(`/api/rules/${rule.id}/disable`, { body: { requestId: randomUUID(), baseVersion: rule.version } })
  await says('合同再改一版？')
  assert.ok((await titles()).includes('合同再改一版？'))
  assert.ok(!(await titles()).includes('合同签了吗？'), 'what it had hidden stays hidden')
})

it('a rule is refused when the list changed since the owner saw it, or when it would hide most of what is open', async (t) => {
  const { says, titles, preview, activate } = await fourMatters(t)
  await says('会议几点？')
  const seen = await preview()
  await says('合同要盖章吗？')
  assert.equal(await activate(seen), 409)

  const everything = { all: [{ field: 'recognizer', op: 'eq', value: 'chat' }] }
  const all = await preview(everything)
  assert.equal(all.blocked, 'over_half')
  assert.ok(await activate(all, everything) >= 400)
  assert.equal((await titles()).length, 6)
})

it('a condition about something the source did not say matches neither way', () => {
  const type = { field: 'entityType', op: 'eq', value: 'mr' }
  assert.equal(evaluate(parsePredicate({ all: [{ not: type }] }), {}), null)
  assert.equal(evaluate(parsePredicate({ all: [{ not: type }] }), { entityType: 'issue' }), true)
})
