import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { agentConversation } from './agent-conversation-fixture.ts'

type Core = Awaited<ReturnType<typeof agentConversation>>

/** Sends a question and runs `meanwhile` while the agent is thinking, once per call. */
async function ask(core: Core, text: string, meanwhile: () => unknown) {
  const { eventually, conversation, reading, calls } = core
  let seen = calls().length
  // The virtual clock waits for a call to finish, so watch for it from outside.
  const watch = setInterval(() => {
    if (calls().length === seen) return
    seen = calls().length
    void meanwhile()
  }, 20)
  const event = conversation.say('peer', text)
  try {
    await eventually(() => !!(reading(event)?.deep_at || reading(event)?.judge_wait || reading(event)?.deep_wait), 'an answer to ' + text)
  } finally { clearInterval(watch) }
  const { judge_wait, deep_wait, judged_at, draft } = reading(event)!
  return { waits: [judge_wait, deep_wait], judged: !!judged_at, drafted: !!draft }
}

describe('an agent that takes seconds to answer', () => {
  it('still gets every question judged and drafted when the person’s page is refreshed meanwhile', async t => {
    const core = await agentConversation(t, { delayMs: 700 })
    const refresh = () => core.store.context.services.twinDirectory!.refresh()
    for (const text of ['最新版发布清单放哪儿了？', '灰度比例现在是多少？', '合同模板在哪个目录？']) {
      assert.deepEqual(await ask(core, text, refresh), { waits: [null, null], judged: true, drafted: true }, text)
    }
    assert.equal(core.calls().length, 6, 'one judgement and one draft each, nothing paid for twice')
  })

  it('is asked again, not dropped, when what it read was withdrawn meanwhile', async t => {
    const core = await agentConversation(t, { delayMs: 700 })
    let paused = false
    const outcome = await ask(core, '最新版发布清单放哪儿了？', () => {
      if (paused) return
      paused = true
      core.store.knowledgeJournal.setMemoryPaused(core.owner, true, core.clock.now().getTime())
    })
    assert.deepEqual(outcome, { waits: [null, null], judged: true, drafted: true })
    assert.equal(core.calls().length, 3, 'the judgement twice, the draft once')
  })
})
