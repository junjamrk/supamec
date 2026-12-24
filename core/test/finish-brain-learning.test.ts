import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { bootBrain } from './brain-daemon-fixture.ts'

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

  it('gives the scheduled 03:00 job the reader', async (t) => {
    const brain = await bootBrain(t, () => nothing)
    brain.connectReader()
    await keepNote(brain)
    await brain.runNightly()
    assert.equal(brain.calls.some(c => c.purpose === 'nightly'), true)
  })
})
