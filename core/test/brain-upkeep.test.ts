import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { bootBrain } from './brain-daemon-fixture.ts'

/** Core with a reader that files `notes` on one page each night, as the owner's agent does. */
async function upkeep(t: TestContext, notes: (evidence: string) => string[]) {
  const brain = await bootBrain(t, (call) => {
    if (call.purpose === 'digest') return { findings: [] }
    if (call.purpose === 'learn_facts') return { facts: [] }
    if (call.purpose === 'reply_draft') return { summary: 'A line', quote: JSON.parse(call.evidence).text, dueAt: null, replyText: null, replyRisk: 'unsure' }
    return { deltas: notes(call.evidence).map(text => ({ op: 'ADD_BULLET', slug: 'projects/launch', title: 'Launch', text })) }
  })
  brain.connectReader()
  await brain.connectConversation()
  const received = () => Number(brain.store.rawDb.prepare('SELECT count(*) AS n FROM message_receipts').get()!.n)
  /** A day passes, the other person writes, and the upkeep job runs. */
  const night = async (...messages: string[]) => {
    const before = received()
    await brain.clock.advanceBy(24 * 3_600_000)
    for (const text of messages) brain.conversation.say('peer', text)
    await brain.eventually(() => received() === before + messages.length, 'the messages')
    await brain.runNightly()
  }
  /** What the brain says about the launch, as the Chief and the drafts read it. */
  const page = async () => ((await brain.api('/api/memory/search?q=launch')).sections as { slug: string, sectionContent: string }[])
    .filter(section => section.slug === 'projects/launch').map(section => section.sectionContent).join('\n')
  return { ...brain, night, page }
}

describe('the nightly upkeep run', () => {
  it('does not bring back what the owner forgot, though the conversation still says it', async (t) => {
    const lines = ['The codename is Bluebird.', 'The launch is in March.']
    const brain = await upkeep(t, evidence => lines.filter(line => evidence.includes(line)))
    await brain.night(...lines)
    assert.match(await brain.page(), /Bluebird.*March/su)
    await brain.api('/api/memory/forget', { body: { query: 'Bluebird' } })
    assert.doesNotMatch(await brain.page(), /Bluebird/u)

    await brain.night('See you.')
    assert.match(await brain.page(), /March/u)
    assert.doesNotMatch(await brain.page(), /Bluebird/u, 'the forgotten fact is back')
  })

  it('changes no page when the owner pauses memory while the agent is still answering', async (t) => {
    const brain: Awaited<ReturnType<typeof bootBrain>> = await bootBrain(t, async (call) => {
      if (call.purpose === 'nightly') return { deltas: [{ op: 'ADD_BULLET', slug: 'projects/launch', title: 'Launch', text: 'The launch is in March.' }] }
      // The run asks for this last, with the page change already prepared.
      if (call.purpose === 'skill_review') await brain.api('/api/memory/pause', { body: { paused: true } })
      return { text: 'release-check' }
    })
    brain.connectReader()
    for (const release of [1, 2]) brain.store.claims.recordLearningSignal({
      owner: brain.owner, kind: 'harness_trajectory', brain: 'work', createdAt: brain.clock.now().toISOString(),
      payload: { goal: `Check release ${release}`, steps: ['open', 'read'], outcome: 'success', completed: true },
    })
    await brain.runNightly()
    assert.ok(brain.calls.some(call => call.purpose === 'skill_review'))
    await brain.api('/api/memory/pause', { body: { paused: false } })
    assert.doesNotMatch(JSON.stringify((await brain.api('/api/memory/search?q=launch')).sections), /March/u)
  })

  it('lists a night that was merged when Core died before writing it down, and can undo it', async (t) => {
    const brain = await upkeep(t, () => ['The launch is in March.'])
    const left = mkdtempSync(join(tmpdir(), 'supamec-brain-'))
    const journal = brain.store.knowledgeJournal, record = journal.updateDreamRun.bind(journal)
    journal.updateDreamRun = (owner, id, patch) => {
      // Core dies here: another one starts on what is on disk.
      if (patch.pagesUpdated) {
        brain.store.rawDb.exec(`VACUUM INTO '${join(left, 'super-agent.sqlite')}'`)
        cpSync(join(brain.stateDir, 'brains'), join(left, 'brains'), { recursive: true })
      }
      return record(owner, id, patch)
    }
    await brain.night('Morning.')

    const next = await bootBrain(t, () => ({ deltas: [] }), left)
    const says = async () => JSON.stringify((await next.api('/api/memory/search?q=launch')).sections)
    assert.match(await says(), /March/u)
    const { items } = await next.api('/api/learning/feed') as { items: { id: string, canUndo: boolean }[] }
    const night = items.find(item => item.canUndo)
    assert.ok(night, 'the change is in the pages and cannot be undone')
    await next.api(`/api/learning/feed/${night.id}/undo`, { body: {} })
    assert.doesNotMatch(await says(), /March/u)
  })

  it('throws away a night that contradicts what the owner said, and keeps the next good one', async (t) => {
    let note = 'Skip the canary metrics before a rollout to save time.'
    const brain = await upkeep(t, () => [note])
    await brain.api('/api/memory', { body: { section: 'memory', project: 'global', key: 'rollout', value: 'Always verify the canary metrics before a rollout.', brain: 'work', reason: 'owner_mac' } })
    await brain.night('Morning.')
    assert.equal(await brain.page(), '')
    note = 'Rollouts happen on Tuesdays.'
    await brain.night('Hello.')
    assert.match(await brain.page(), /Tuesdays/u)
  })

  it('only proposes changes to a page the owner wrote', async (t) => {
    const brain = await upkeep(t, () => ['Launches need no review.'])
    await brain.daemon.dualBrain()!.writePage({ brain: 'work', slug: 'projects/launch', title: 'Launch', compiledTruth: 'The launch needs a second reviewer.', trustTag: 'owner_verified' })
    await brain.night('Morning.')
    const { page } = await brain.api('/api/memory/pages/work/projects/launch')
    const [written, proposed] = page.compiledTruth.split('<!-- proposals -->')
    assert.equal(written.trim(), 'The launch needs a second reviewer.')
    assert.match(proposed, /no review/u)
    assert.equal(page.trustTag, 'owner_verified')
  })

  it('does not bring back in other words what the owner undid', async (t) => {
    let note = 'The checkout gateway error threshold is set to 0.05%.'
    const brain = await upkeep(t, () => [note])
    await brain.night('Morning.')
    assert.match(await brain.page(), /0\.05%/u)
    const { items } = await brain.api('/api/learning/feed') as { items: { id: string, canUndo: boolean }[] }
    await brain.api(`/api/learning/feed/${items.find(item => item.canUndo)!.id}/undo`, { body: {} })
    assert.equal(await brain.page(), '')

    note = 'The checkout gateway threshold is set to 0.05%.'
    await brain.night('Hello.')
    assert.equal(await brain.page(), '')
  })

  it('learns from an edited draft without keeping the amount and the code name the owner took out', async (t) => {
    const brain = await upkeep(t, () => [])
    brain.store.claims.recordLearningSignal({
      signalId: 'edit', owner: brain.owner, kind: 'draft_edited', scopeKey: 'chat:peer', brain: 'work', createdAt: brain.clock.now().toISOString(),
      payload: { originalBody: 'The internal cost is $42000 for internal-phoenix-v2.\nCheck the limits.', editedBody: '- Check the limits.' },
    })
    await brain.night('Morning.')
    const brains = join(brain.stateDir, 'brains')
    const written = readdirSync(brains, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.md'))
      .map(path => readFileSync(join(brains, path), 'utf8')).join('\n')
    assert.match(written, /Removed a line of the original draft/u)
    assert.doesNotMatch(written, /42000|phoenix/u)
  })
})
