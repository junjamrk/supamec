import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { agentConversation, type Script } from './agent-conversation-fixture.ts'

const asked = '麻烦把蓝桥合同扫描件发我一下。', said = '合同扫描件已经发你了'
const labels = {
  [asked]: { should_speak: false },
  [said]: { same_matter: 'A', progress: 'done' },
}

/** They ask for a file, the owner says it was sent. Returns the matter as the to-do list shows it. */
async function closing(t: TestContext, script: Script) {
  const core = await agentConversation(t, { labels })
  const { conversation, eventually, reading, api, configure } = core
  const request = conversation.say('peer', asked)
  await eventually(() => !!reading(request)?.judged_at, 'the request to be read')
  configure({ labels, ...script })
  const reply = conversation.say('owner', said)
  await eventually(() => !!(reading(reply)?.judged_at || reading(reply)?.judge_wait), 'the reply to be read')
  const matters = core.store.rawDb.prepare('SELECT status FROM matters').all().map(row => row.status)
  return { ...core, matters, api }
}

describe('an agent that translates the line it was asked to quote', () => {
  it('closes the matter when it quotes the words of the message', async t => {
    const { matters, calls } = await closing(t, {})
    assert.deepEqual(matters, ['resolved'])
    assert.equal(calls().filter(call => call.evidence?.text === said).length, 0, 'the first answer already carried the quote')
  })

  it('is asked once more, and then closes the matter', async t => {
    const { matters } = await closing(t, { quote: 'Sent it to you', corrects: true })
    assert.deepEqual(matters, ['resolved'])
  })

  it('leaves the matter open and says why when no answer quotes the message', async t => {
    const { matters, store } = await closing(t, { quote: 'Sent it to you' })
    assert.deepEqual(matters, ['pending_owner'])
    const notes = store.rawDb.prepare("SELECT summary FROM reading_findings WHERE kind='unread'").all().map(row => String(row.summary))
    assert.equal(notes.length, 1)
    assert.match(notes[0]!, /合同扫描件已经发你了.*没有自动了结/u)
  })

  it('still drafts a reply to a question', async t => {
    const core = await agentConversation(t, { quote: 'Where is the list?', corrects: true })
    const event = core.conversation.say('peer', '最新版发布清单放哪儿了？')
    await core.eventually(() => !!(core.reading(event)?.deep_at || core.reading(event)?.deep_wait), 'a draft')
    assert.ok(core.reading(event)!.draft)
  })

  it('shows the draft for review even when no answer quotes the message, and keeps the message as the title', async t => {
    const core = await agentConversation(t, { quote: 'Where is the list?' })
    const event = core.conversation.say('peer', '最新版发布清单放哪儿了？')
    await core.eventually(() => !!(core.reading(event)?.deep_at || core.reading(event)?.deep_wait), 'a draft')
    const { delivery } = await core.session()
    assert.deepEqual([delivery?.text, delivery?.level], ['在共享目录里。', 'ask'])
    assert.equal(core.store.rawDb.prepare('SELECT title FROM matters').get()!.title, '最新版发布清单放哪儿了？')
  })
})
