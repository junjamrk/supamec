import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { bootBrain } from './brain-daemon-fixture.ts'

/** Core whose reader takes "I work from the X office" as a fact about the speaker, and drafts from what it is given. */
async function learning(t: TestContext) {
  const brain = await bootBrain(t, (call) => {
    const evidence = JSON.parse(call.evidence)
    if (call.purpose === 'nightly') return { deltas: [] }
    if (call.purpose === 'digest') {
      return { findings: ((evidence.messages ?? evidence.lines ?? []) as { id: string, text: string }[]).filter(line => line.text.includes('office'))
        .map(line => ({ id: line.id, kind: 'knowledge', summary: 'Office', quote: line.text, related: null })) }
    }
    if (call.purpose === 'learn_facts') {
      return { facts: (evidence.messages as { id: string, text: string }[]).map(({ id, text }) =>
        ({ id, about: 'speaker', name: null, quote: text, lasting: true, tellable: true, replaces: null, topic: 'office', fact: /from the (\w+) office/u.exec(text)![1] })) }
    }
    return { summary: 'A question', quote: evidence.text, dueAt: null, replyText: null, replyRisk: 'unsure' }
  })
  brain.connectReader()
  await brain.connectConversation()
  const count = (table: string, where: string) => Number(brain.store.rawDb.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get()!.n)
  let taught = 0
  /** The other person says it, and the night learns from it. */
  const says = async (text: string) => {
    brain.conversation.say('peer', text)
    taught += 1
    await brain.eventually(() => count('events', '1') === count('reading_items', 'judged_at IS NOT NULL') && count('events', '1') >= taught, 'the judgment')
    await brain.clock.advanceBy(16 * 60_000)
    await brain.eventually(() => count('reading_findings', "kind='knowledge'") >= taught, 'the finding')
    await brain.runNightly()
  }
  const draftFor = async (text: string) => {
    brain.conversation.say('peer', text)
    const draft = () => brain.calls.findLast(c => c.purpose === 'reply_draft' && c.evidence.includes(text))?.evidence
    await brain.eventually(() => Boolean(draft()), 'the draft')
    return draft()!
  }
  return { ...brain, says, draftFor }
}

it('a fact the owner corrected is used in the next draft, and what is said later does not change it back', async (t) => {
  const brain = await learning(t)
  await brain.says('I work from the Berlin office now.')
  assert.match(await brain.draftFor('Where shall we meet?'), /"key":"office","value":"Berlin"/u)
  const { claims } = await brain.api('/api/memory/inspect') as { claims: { claimId: string, value: string }[] }
  await brain.api(`/api/memory/claims/${claims.find(claim => claim.value === 'Berlin')!.claimId}`, { method: 'PATCH', body: { value: 'Madrid' } })
  assert.match(await brain.draftFor('And where for lunch?'), /"key":"office","value":"Madrid"/u)

  await brain.says('I work from the Berlin office most days.')
  const draft = await brain.draftFor('And for dinner?')
  assert.match(draft, /"key":"office","value":"Madrid"/u)
  assert.doesNotMatch(draft, /"value":"Berlin"/u)
})

it('a fact the owner forgot is not learned again when somebody repeats it', async (t) => {
  const brain = await learning(t)
  await brain.says('I work from the Berlin office now.')
  assert.match(await brain.draftFor('Where shall we meet?'), /"key":"office","value":"Berlin"/u)
  await brain.api('/api/memory/forget', { body: { query: 'Berlin' } })
  await brain.says('As I said, I work from the Berlin office now.')
  assert.doesNotMatch(await brain.draftFor('And where for lunch?'), /"key":"office"/u)
  await brain.says('I work from the Lisbon office now.')
  assert.match(await brain.draftFor('And for dinner?'), /"key":"office","value":"Lisbon"/u)
})
