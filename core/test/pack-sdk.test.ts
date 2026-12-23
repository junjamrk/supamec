import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../main.ts'
import type { ScenarioPack } from '../sdk/index.ts'
import { inMemoryLoopbackClient } from './loopback.ts'

test('a voice-only pack serves the stream API across an engine restart', async t => {
  const request = inMemoryLoopbackClient(t)
  const received: string[] = []
  const pack: ScenarioPack = {
    id: 'meeting-notes', displayName: 'Meeting notes', version: '1.0.0',
    createVoiceService() {
      assert.equal(this.id, 'meeting-notes')
      return {
        async ingestStreamChunk(chunk) {
          received.push(chunk.text)
          return { meetingId: chunk.meetingId, track: chunk.track, bufferedCount: 1 }
        },
        async ingestTranscript() { throw new Error('Unexpected transcript') },
        async finalizeStreamedMeeting() { throw new Error('Unexpected finalization') },
      }
    },
  }
  const token = 'voice-sdk-owner-token'
  const engine = createEngine({
    dbPath: ':memory:', apiPort: 0, connectors: {}, capabilities: [], packs: [pack],
    clock: new VirtualClock('2030-01-01T00:00:00Z'),
    personalAccess: { owner: 'owner', token, canView: () => true },
  })
  t.after(() => engine.stop())
  for (const text of ['first chunk', 'after restart']) {
    const url = await engine.start()
    const response = await request(url + '/api/voice/stream', {
      method: 'POST', headers: { 'x-mec-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ meetingId: 'standup', track: 'self', text }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, meetingId: 'standup', track: 'self', bufferedCount: 1 })
    await engine.stop()
  }
  assert.deepEqual(received, ['first chunk', 'after restart'])
})

test('standalone engine defaults and explicit empty selection have independent registries', async t => {
  inMemoryLoopbackClient(t)
  const options = {
    dbPath: ':memory:', apiPort: 0, connectors: {}, capabilities: [],
    clock: new VirtualClock('2030-01-01T00:00:00Z'),
  }
  const standalone = createEngine(options)
  const empty = createEngine({ ...options, packs: [] })
  t.after(() => Promise.all([standalone.stop(), empty.stop()]).then(() => {}))
  await Promise.all([standalone.start(), empty.start()])
  assert.deepEqual(standalone.packRegistry()!.list().map(pack => pack.id), ['coding', 'github', 'research', 'work'])
  assert.deepEqual(empty.packRegistry()!.list(), [])
  assert.notEqual(standalone.packRegistry()!.loadBuiltin('coding'), empty.packRegistry()!.loadBuiltin('coding'))
})
