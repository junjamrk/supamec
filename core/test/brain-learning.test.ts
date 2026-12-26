import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildChiefFixedTurnContextEnvelope } from '../knowledge/fixed-context-data.ts'
import { indexDocument } from '../knowledge/scoped-documents.ts'
import { rememberTold } from '../knowledge/told-facts.ts'
import { createPeopleDirectory } from '../bootstrap/people.ts'
import { emptyPeopleDirectory, type PeopleHost } from '../pack-ports.ts'
import { isHearsay, saidBy } from '../reading/shared-facts.ts'
import { bootBrain, type ReaderCall } from './brain-daemon-fixture.ts'
import { repository, ScriptedAgent } from './scripted-agent.ts'

const nothing = { deltas: [] }
type Brain = Awaited<ReturnType<typeof bootBrain>>
const keepNote = (brain: Brain) => brain.daemon.dualBrain()!.writePage({
  brain: 'work', slug: 'projects/apollo', title: 'Apollo', compiledTruth: 'Apollo ships in March.', trustTag: 'agent_dreamed', sensitivity: 'normal', caller: 'owner',
})

describe('the nightly job in agent mode', () => {
  it('uses the designated reader, and reads the night again once a reader appears', async (t) => {
    const brain = await bootBrain(t, () => nothing)
    const { store, owner } = brain
    await keepNote(brain)
    await brain.runNightly()
    assert.equal(brain.calls.length, 0)
    assert.ok(store.ops.getLastDreamRunAt(owner, 'L2_nightly', { brain: 'work' }), 'the night without a reader was recorded')
    brain.connectReader()
    const caughtUp = await brain.api('/api/memory/dream/catchup', { body: {} })
    assert.equal(brain.calls.filter(c => c.purpose === 'nightly').length, 1, JSON.stringify(caughtUp).slice(0, 400))
  })

  it('runs on the Chief\'s agent when the owner presses Run with background reading off, without the chats, and says what it did', async (t) => {
    const facts = (text: string) => /short answers/u.test(text) ? { about: 'owner', topic: 'style', fact: 'Likes short answers' } : undefined
    const brain = await bootBrain(t, learner(facts))
    const { store, owner } = brain
    const said = () => {
      const scheduler = brain.daemon.routineScheduler()!
      const [run] = scheduler.listRuns(owner, scheduler.listRoutines(owner).find(row => row.match?.builtin === 'dream')!.routineId)
      return run && 'result' in run ? run.result : ''
    }
    store.harness.upsertDurableRequest({ owner, scope: 'chief_ask', requestId: 'a', status: 'completed', bootEpoch: 'test', mainQuestion: 'I like short answers', nowMs: brain.clock.now().getTime() })
    await brain.runNightly()
    assert.match(said(), /幕僚用的程序现在不能用/u, 'no agent answers, and the result says so')

    const present: string[] = []
    const { readingModels } = store.context.services
    readingModels!.using = choice => { present.push(choice.id); return Object.assign(Object.create(brain.reader), { available: () => true }) }
    await brain.runNightly()
    assert.deepEqual(present, ['claude-code'])
    assert.match(said(), /整理完成：记下 1 条事实，更新 1 页/u)
    assert.match(said(), /聊天没有读/u)
    assert.match(brain.daemon.dualBrain()!.readPage('work', 'system/about-you', 'owner')!.compiledTruth, /Likes short answers/u)
    await brain.runNightly()
    assert.match(said(), /没有要记的新东西/u)
  })

  it('gives the scheduled 03:00 job the reader', async (t) => {
    const brain = await bootBrain(t, () => nothing)
    brain.connectReader()
    await keepNote(brain)
    await brain.runNightly()
    assert.equal(brain.calls.some(c => c.purpose === 'nightly'), true)
  })
})

/** Plays the owner's agent: files statements as knowledge, turns them into facts, and drafts from what it is given. */
function learner(facts: (text: string) => Record<string, unknown> | undefined) {
  return (call: ReaderCall) => {
    const evidence = JSON.parse(call.evidence)
    if (call.purpose === 'digest') {
      const lines = (evidence.messages ?? evidence.lines ?? []) as Array<{ id: string, text: string }>
      return { findings: lines.filter(line => !line.text.endsWith('?')).map(line => ({
        id: line.id, kind: 'knowledge', summary: 'Office location', quote: line.text, related: null,
      })) }
    }
    if (call.purpose === 'learn_facts') {
      return { facts: (evidence.messages as Array<{ id: string, text: string }>).flatMap(({ id, text }) => {
        const fact = facts(text)
        return fact ? [{ id, about: 'speaker', name: null, quote: text, lasting: true, tellable: true, replaces: null, ...fact }] : []
      }) }
    }
    if (call.purpose === 'nightly') return nothing
    return { summary: 'A question', quote: evidence.text, dueAt: null, replyText: null, replyRisk: 'unsure' }
  }
}

const office = (text: string) => /office/u.test(text) ? { topic: 'office', fact: /Lisbon/u.test(text) ? 'Lisbon' : 'Berlin' } : undefined

describe('facts learned from conversations', () => {
  it('uses a fact said only in a conversation when drafting to that person later, and lets a newer one replace it', async (t) => {
    const brain = await bootBrain(t, learner(office))
    brain.connectReader()
    await brain.connectConversation()
    const { say, peer } = brain.conversation
    const facts = () => brain.store.rawDb.prepare("SELECT count(*) AS n FROM reading_findings WHERE kind='knowledge'").get()!.n
    /** Direct messages are summarised a quarter of an hour after they are judged. */
    const readAndLearn = async (count: number) => {
      const judged = () => Number(brain.store.rawDb.prepare('SELECT count(*) AS n FROM reading_items WHERE judged_at IS NOT NULL').get()!.n)
      const waiting = Number(brain.store.rawDb.prepare('SELECT count(*) AS n FROM events').get()!.n)
      await brain.eventually(() => judged() >= Math.max(waiting, 2 * count - 1), 'the judgment')
      await brain.clock.advanceBy(16 * 60_000)
      await brain.eventually(() => facts() === count, 'the finding')
      await brain.runNightly()
    }
    const lastDraft = () => brain.calls.findLast(call => call.purpose === 'reply_draft')?.evidence ?? ''

    say('peer', 'I work from the Berlin office now.')
    await readAndLearn(1)
    say('peer', 'Where should we meet next week?')
    await brain.eventually(() => lastDraft().includes('Where should we meet'), 'the draft')
    assert.match(lastDraft(), /"key":"office","value":"Berlin"/u)

    say('peer', 'We moved, I am working from the Lisbon office.')
    await readAndLearn(2)
    say('peer', 'Can you visit us?')
    await brain.eventually(() => lastDraft().includes('Can you visit'), 'the second draft')
    assert.match(lastDraft(), /"key":"office","value":"Lisbon"/u)
    assert.doesNotMatch(lastDraft(), /"value":"Berlin"/u)

    const slug = brain.store.context.services.twinDirectory!.pageSlug(brain.owner, { accountId: brain.conversation.me, participantRef: peer })!
    const page = brain.daemon.dualBrain()!.readPage('work', slug, 'owner')!
    assert.match(page.compiledTruth, /3 received, 0 sent/u, 'the directory keeps its part of the page')
    assert.match(page.compiledTruth, /office\*\*: Lisbon \[历史演进: 原值 Berlin/u)
    const history = brain.store.claims.queryClaims({ owner: brain.owner, brain: 'work', subjectIds: [slug], status: 'all' })
    assert.deepEqual(history.map(c => [c.value, c.status, c.trustTag, Boolean(c.tValidTo)]).sort(),
      [['Berlin', 'superseded', 'agent_consolidated', true], ['Lisbon', 'active', 'agent_consolidated', false]])
    assert.equal(brain.store.claims.queryClaims({ owner: brain.owner, brain: 'work', status: 'contested' }).length, 0)

    await brain.api(`/api/sources/${brain.conversation.adapter.id}/disconnect`, { body: { erase: true } })
    await brain.runNightly()
    assert.doesNotMatch(brain.daemon.dualBrain()!.readPage('work', slug, 'owner')?.compiledTruth ?? '', /Lisbon/u, 'erasing the source erases what it taught')
  })
  it('learns what the owner tells the Chief, and keeps what must not be repeated away from drafts', async (t) => {
    const told: Record<string, Record<string, unknown>> = {
      'Peer likes short answers': { about: 'other', name: 'Peer', topic: 'style', fact: 'Likes short answers' },
      'Peer is about to be promoted, keep it quiet': { about: 'other', name: 'Peer', topic: 'promotion', fact: 'Will be promoted', tellable: false },
      'I lead the Apollo project': { about: 'owner', topic: 'project', fact: 'Leads Apollo' },
      'My blood test is on Friday': { about: 'owner', topic: 'health', fact: 'Blood test on Friday', tellable: false },
    }
    const brain = await bootBrain(t, learner(text => told[text]))
    brain.connectReader()
    await brain.connectConversation()
    brain.conversation.say('peer', 'Hello?')
    await brain.eventually(() => brain.calls.some(c => c.purpose === 'reply_draft'), 'the first message')
    for (const [i, question] of Object.keys(told).entries()) {
      brain.store.harness.upsertDurableRequest({
        owner: brain.owner, scope: 'chief_ask', requestId: `ask-${i}`, status: 'completed', bootEpoch: 'test', mainQuestion: question, nowMs: brain.clock.now().getTime(),
      })
    }
    await brain.runNightly()
    brain.conversation.say('peer', 'What are you working on?')
    await brain.eventually(() => brain.calls.some(c => c.purpose === 'reply_draft' && c.evidence.includes('working on')), 'the draft')
    const draft = brain.calls.findLast(c => c.purpose === 'reply_draft')!.evidence
    assert.match(draft, /Likes short answers/u)
    assert.match(draft, /Leads Apollo/u)
    assert.doesNotMatch(draft, /promoted|Blood test/u)
    const about = brain.daemon.dualBrain()!.readPage('work', 'system/about-you', 'external')!.compiledTruth
    assert.match(about, /Leads Apollo/u)
    assert.doesNotMatch(about, /Blood test/u)
    assert.equal(brain.calls.filter(c => c.purpose === 'learn_facts').length, 1)
    await brain.runNightly()
    assert.equal(brain.calls.filter(c => c.purpose === 'learn_facts').length, 1, 'nothing is read twice')
  })
})

describe('undoing an upkeep run', () => {
  const canUndo = async (brain: Brain) =>
    ((await brain.api('/api/learning/feed')).items as Array<{ kind: string, canUndo: boolean }>).some(item => item.kind === 'dream' && item.canUndo)
  it('stays possible after an assistant wrote a note or another page changed, until its own page changes', async (t) => {
    const brain = await bootBrain(t, () => nothing)
    const dual = brain.daemon.dualBrain()!
    await keepNote(brain)
    await brain.api('/api/memory/dream', { body: { brain: 'work', pages: [{ slug: 'projects/zephyr', title: 'Zephyr', compiledTruth: 'Zephyr ships in May.' }] } })
    brain.daemon.memoryRouter()!.writeNote({ owner: brain.owner, specId: 'x', writerClearance: 'normal', section: 'fact', key: 'k', value: 'A note', at: brain.clock.now().getTime() })
    assert.ok(await canUndo(brain), 'a note beside the pages')
    await dual.writePage({ brain: 'work', slug: 'projects/zephyr', title: 'Zephyr', compiledTruth: 'Zephyr ships in June.', trustTag: 'agent_dreamed', sensitivity: 'normal', caller: 'owner' })
    assert.equal(await canUndo(brain), false, 'its page has changed since')
  })
})

describe('what the owner told the Chief about someone they have not heard from yet', () => {
  it('is in the first draft to that person, and moves to their page once the directory knows them', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    brain.connectReader()
    const { store, owner } = brain
    store.harness.upsertDurableRequest({
      owner, scope: 'chief_ask', requestId: 'now', status: 'in_flight', sessionId: 'chief-1', mainQuestion: 'Note: Peer is allergic to nuts.', nowMs: brain.clock.now().getTime(),
    })
    const told = rememberTold(store, {
      owner, sessionId: 'chief-1', about: 'Peer', topic: 'food', fact: 'Allergic to nuts', quote: 'Peer is allergic to nuts', tellable: true, at: brain.clock.now().getTime(),
    })
    assert.equal(told.ok, true)
    await brain.connectConversation()
    brain.conversation.say('peer', 'Where shall we have lunch?')
    const draft = () => brain.calls.findLast(c => c.purpose === 'reply_draft')?.evidence
    await brain.eventually(() => Boolean(draft()), 'the draft')
    assert.match(draft()!, /Allergic to nuts/u)

    await brain.runNightly()
    const slug = store.context.services.twinDirectory!.pageSlug(owner, { accountId: brain.conversation.me, participantRef: brain.conversation.peer })!
    assert.notEqual(slug, 'people/peer')
    assert.match(brain.daemon.dualBrain()!.readPage('work', slug, 'owner')!.compiledTruth, /Allergic to nuts/u)
    assert.equal(brain.daemon.dualBrain()!.readPage('work', 'people/peer', 'owner'), null)
  })
})

describe('what the owner wrote about themselves', () => {
  it('reaches the Chief and the next draft at once, and leaves both when it is removed', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    brain.connectReader()
    await brain.connectConversation()
    const chiefContext = () => buildChiefFixedTurnContextEnvelope({
      owner: brain.owner, store: brain.store, memoryRouter: brain.daemon.memoryRouter()!, access: { caller: 'external' },
    }).envelope.aboutOwnerMarkdown
    const draftFor = async (text: string) => {
      brain.conversation.say('peer', text)
      const draft = () => brain.calls.findLast(c => c.purpose === 'reply_draft' && c.evidence.includes(text))?.evidence
      await brain.eventually(() => Boolean(draft()), 'the draft')
      return draft()!
    }
    const { record } = await brain.api('/api/memory', { body: { section: 'user', project: 'global', key: 'identity', value: 'I design bridges in Porto.', reason: 'owner_web' } })
    await brain.api('/api/memory', { body: { section: 'user', project: 'global', key: 'clinic', value: 'Sees Dr. Lima monthly.', reason: 'owner_web' } })
    await brain.eventually(() => chiefContext().includes('I design bridges in Porto.'), 'the Chief')
    assert.doesNotMatch(chiefContext(), /Lima/u)
    const draft = await draftFor('What do you do?')
    assert.match(draft, /I design bridges in Porto\./u)
    assert.doesNotMatch(draft, /Lima/u)

    await brain.api(`/api/memory/${record.id}/undo`, { body: {} })
    await brain.eventually(() => !chiefContext().includes('bridges'), 'the removal')
    assert.doesNotMatch(await draftFor('And now?'), /bridges/u)
  })
})

describe('speaking style', () => {
  it('drafts in the style corrected in that conversation, whole, without rules from other conversations', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    brain.connectReader()
    await brain.connectConversation()
    const long = 'Open with the decision, then the reason, then what happens next, and stop there without a closing line. '.repeat(3).trim()
    await brain.api('/api/memory/styles', { method: 'PUT', body: { scopeKind: 'session', scopeId: brain.conversation.room, styleText: `Call them Pia\n${long}` } })
    await brain.api('/api/memory/styles', { method: 'PUT', body: { scopeKind: 'session', scopeId: 'group:elsewhere', styleText: 'Use emoji' } })
    await brain.api('/api/memory/styles', { method: 'PUT', body: { scopeKind: 'channel', scopeId: 'feishu', styleText: 'No greetings' } })
    brain.conversation.say('peer', 'Any news?')
    const draft = () => brain.calls.findLast(c => c.purpose === 'reply_draft')?.evidence
    await brain.eventually(() => Boolean(draft()), 'the draft')
    const { style } = JSON.parse(draft()!).twin.aboutYou as { style: string }
    assert.deepEqual(style.split('\n').slice(0, 3), ['- Call them Pia', `- ${long}`, '- No greetings'])
    assert.doesNotMatch(style, /emoji/u)
  })
})

describe('skills learned from real runs', () => {
  it('publishes a workflow after the host checked it in three separate runs, and says that is why', async (t) => {
    const answer = learner(() => undefined)
    // The reader names the kind of work; the distiller asks for one short slug.
    const brain = await bootBrain(t, call => /task pattern slug/u.test(call.instruction) ? { text: 'raise-limit-value' } : answer(call))
    brain.connectReader()
    const agent = new ScriptedAgent()
    brain.daemon.runtimeRegistry()!.register(agent.adapter)
    const repo = repository(brain.stateDir, { Makefile: 'test:\n\tgrep -q ok value.txt\n', 'value.txt': 'ok 0\n' })
    const work = async (n: number, value: string) => {
      const { run } = brain.harness.startRun({ owner: brain.owner, title: `job ${n}` })
      const { sessions } = await brain.harness.spawn({
        runId: run.runId, mode: 'single', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui', cwd: repo, autoStart: true,
        workspaceMode: 'worktree', sandboxTier: 'seatbelt_rw', prompt: `Raise the limit to ${n}`,
      })
      const { sessionId } = sessions[0]!
      const input = agent.started.findLast(s => s.sessionId === sessionId)!
      agent.step(sessionId, 'read', `Read value ${n}`)
      agent.step(sessionId, 'edit', `Edit value ${n}`)
      writeFileSync(join(input.worktreePath!, 'value.txt'), value)
      agent.finish(sessionId, `Raised the limit to ${n}`)
      assert.equal(await brain.harness.waitForSessionIdle(sessionId, 60_000), true)
      await brain.clock.advanceBy(60_000)
    }
    const learned = () => brain.daemon.skillLoader()!.listSkills().filter(skill => skill.name === 'raise-limit-value')

    await work(1, 'ok 1\n')
    await work(2, 'bad\n')
    await work(3, 'ok 3\n')
    await work(4, 'ok 4\n')
    await brain.runNightly()
    assert.equal(learned().length, 0, 'only two checked runs since the failure')

    await work(5, 'ok 5\n')
    await brain.clock.advanceBy(9 * 3_600_000)
    await brain.runNightly()
    assert.equal(learned().length, 1)
    const text = readFileSync(learned()[0]!.path, 'utf8')
    assert.match(text, /published_on: repeated_success/u)
    assert.match(text, /3 separate runs of \/raise-limit-value passed the host's own check\. No with-and-without comparison was run\./u)
    assert.match(text, /Checked with: `make test`/u)
    assert.doesNotMatch(text, /allowed-tools/u, "an agent's own tools must not become a limit")
  })
})

describe('an agent Chief', () => {
  it('sees the playbooks and can open one on a default install, but cannot run skill scripts', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    const agent = new ScriptedAgent('acp:claude-code')
    brain.daemon.runtimeRegistry()!.register(agent.adapter)
    const asked = brain.api('/api/chief/ask', { body: { question: 'Research three options for me' } })
    await brain.eventually(() => agent.started.length === 1, 'the Chief')
    const turn = agent.started[0]!
    assert.match(turn.systemPrompt ?? '', /multi-source-research/u)

    let id = 0
    const call = async (method: string, params: Record<string, unknown>, session?: string) => {
      const response = await brain.request(`${brain.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${turn.envAllowlist!.MEC_SESSION_TOKEN}`, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: id += 1, method, params }),
      })
      return { session: response.headers.get('mcp-session-id') ?? undefined, text: await response.text() }
    }
    const { session } = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'chief', version: '1' } })
    const tools = (await call('tools/list', {}, session)).text
    // Both would be looked up, so they would be among the names `find_tool` gives.
    assert.match(tools, /Names: [^"]*\bread_skill\b/u)
    assert.doesNotMatch(tools, /run_skill_script/u)
    assert.match((await call('tools/call', { name: 'read_skill', arguments: { name: 'multi-source-research' } }, session)).text, /multi-source-research/u)
    agent.finish(turn.sessionId, 'Here are three options.')
    await asked
  })
})

describe('documents attached to a conversation', () => {
  it('reach drafts in that conversation, as the passage that answers the message', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    brain.connectReader()
    await brain.connectConversation()
    const draft = async (text: string) => {
      brain.conversation.say('peer', text)
      const found = () => brain.calls.findLast(c => c.purpose === 'reply_draft' && c.evidence.includes(text))
      await brain.eventually(() => Boolean(found()), 'the draft')
      return JSON.parse(found()!.evidence).twin.documents as Array<{ title: string, text: string }> | undefined
    }
    assert.equal(await draft('Hello?'), undefined)
    const session = brain.store.rawDb.prepare('SELECT session FROM reading_items LIMIT 1').get()!.session as string
    const attach = (target: string, title: string, chunks: string[]) => indexDocument(brain.daemon.dualBrain()!.workAdapter, brain.owner, { kind: 'session', sessionId: target }, {
      path: `${title}.md`, title, chunks: chunks.map((text, i) => ({ text, startLine: i * 10 + 1, endLine: i * 10 + 9 })),
    })
    attach(session, 'Offer', ['Introduction and contact details.', 'The warranty lasts thirty months from delivery.'])
    attach('work:person:someone-else', 'Other offer', ['The warranty lasts two months.'])
    const documents = await draft('How long is the warranty?')
    assert.deepEqual(documents!.map(d => d.text), ['The warranty lasts thirty months from delivery.'])
  })
})

describe('the people directory', () => {
  it('takes in only messages it has not seen, and ignores unrelated writes', async (t) => {
    const brain = await bootBrain(t, learner(() => undefined))
    await brain.connectConversation()
    const { store, owner } = brain
    const count = () => Number(store.rawDb.prepare('SELECT count(*) AS n FROM message_receipts').get()!.n)
    for (const text of ['One', 'Two', 'Three']) brain.conversation.say('peer', text)
    await brain.eventually(() => count() === 3, 'three messages')
    await store.context.services.twinDirectory!.refresh()
    const evidence = () => Number(store.rawDb.prepare('SELECT count(*) AS n FROM work_person_evidence').get()!.n)
    assert.equal(evidence(), 3)

    let host!: PeopleHost
    const registry = store.context.packRegistry
    const provider = registry.peopleCapability()!
    t.mock.method(registry, 'peopleCapability', () => ({ ...provider, createPeopleDirectory: (h: PeopleHost) => { host = h; return emptyPeopleDirectory } }))
    t.mock.method(registry, 'onRetired', () => {})
    createPeopleDirectory({ store, owner, dualBrain: brain.daemon.dualBrain()!, nowMs: () => brain.clock.now().getTime() })
    const read = () => [...host.sessions()].flatMap(session => [...session.interactions()].map(i => i.id))
    assert.deepEqual(read(), [], 'nothing new')
    const version = host.archiveVersion!()
    store.packKv.set(owner, 'unrelated', 'key', 1)
    assert.equal(host.archiveVersion!(), version)

    await brain.clock.advanceBy(60_000)
    const fourth = brain.conversation.say('peer', 'Four')
    await brain.eventually(() => count() === 4, 'the fourth message')
    assert.notEqual(host.archiveVersion!(), version)
    assert.deepEqual(read(), [fourth])
    assert.deepEqual(read(), [fourth], 'an unfinished pass is repeated')
    host.settled!()
    assert.deepEqual(read(), [])
  })
})

it('tells what a person said themselves from what someone else said about them', async (t) => {
  const brain = await bootBrain(t, learner(() => undefined))
  await brain.connectConversation()
  const { peer, me, say } = brain.conversation
  const theirs = { sourceRef: say('peer', 'I moved to Porto.'), trustTag: 'agent_consolidated' as const }
  const mine = { sourceRef: say('owner', 'Ana moved to Porto.'), trustTag: 'agent_consolidated' as const }
  const db = brain.store.rawDb
  await brain.eventually(() => Number(db.prepare('SELECT count(*) AS n FROM message_receipts').get()!.n) === 2, 'both messages')
  const ana = peer.replace('2002', '3003')
  assert.equal(saidBy(db, theirs, peer), true)
  assert.equal(isHearsay(db, theirs, peer), false)
  assert.equal(isHearsay(db, theirs, ana), true, 'the peer talking about Ana never reaches Ana')
  assert.equal(isHearsay(db, mine, ana), false)
  assert.notEqual(me, peer)
})

it('only the displayed version of an owner proposal can be confirmed, once', async t => {
  const { store, owner, api } = await bootBrain(t, () => nothing)
  const db = store.rawDb
  db.prepare(`INSERT INTO learning_proposals VALUES ('sample', ?, 'dream_owner_locked', 'kb:apollo', ?, 'open', ?, NULL)`)
    .run(owner, JSON.stringify({ proposedChange: 'Move launch to May' }), Date.now())
  const proposal = async () => (await api('/api/learning/feed')).items.find((row: { sourceId: string }) => row.sourceId === 'sample')
  const confirm = (id: string) => api('/api/learning/feed/' + id + '/confirm', { body: {} })
  const inBriefing = async () => {
    const { unified_briefing } = await api('/api/digest/latest?slot=morning')
    return unified_briefing.sections.learning_proposals.some((row: { proposalId: string }) => row.proposalId === 'sample')
  }
  const first = await proposal()
  assert.equal(await inBriefing(), true)
  db.prepare("UPDATE learning_proposals SET payload_json=? WHERE proposal_id='sample'").run(JSON.stringify({ proposedChange: 'Move launch to June' }))
  await assert.rejects(confirm(first.id), /409/u)
  const next = await proposal()
  assert.equal(next.state, 'proposed')
  assert.equal((await confirm(next.id)).ok, true)
  await assert.rejects(confirm(next.id), /409/u)
  const done = await proposal()
  assert.equal(done.status, 'accepted')
  assert.equal(done.canUndo, false)
  assert.equal(done.state, 'confirmed')
  assert.equal(await inBriefing(), false)
})
