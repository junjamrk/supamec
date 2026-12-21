import { voiceStyleFixture } from './voice-style-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { VoicePackService, type VoiceMeetingTranscript } from '../../packs/voice/index.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { Store } from '../storage/store.ts'

const at = Date.parse('2026-12-09T04:00:00Z')
const transcript: VoiceMeetingTranscript = {
  owner: 'alice', meetingId: 'release', title: '发布同步', selfSpeaker: 'Alice',
  startedAtIso: new Date(at).toISOString(),
  segments: [{ track: 'self', speaker: 'Alice', startMs: 1200, text: '我明天处理发布检查。' }],
}

test('Voice preserves one meeting episode and one canonical commitment per owner across concurrent retries and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'unified-voice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.sqlite')
  function host() {
    const store = new Store(path)
    const bridge = new PerceptionBridge({
      db: store.rawDb, owner: transcript.owner, openLoops: store.openLoops,
      attentionEngine: new AttentionEngine(store.rawDb), clockMs: () => at + 30_000,
    })
    const voice = new VoicePackService({
      store, getReadingModels: () => voiceStyleFixture(store, { directions: ['i_owe'] }),
      loopLedger: store.openLoops,
      onTranscript: meeting => bridge.ingestVoiceTranscript(meeting),
    })
    return { store, voice, close: () => { bridge.close(); store.close() } }
  }
  let service = host()
  t.after(() => service.close())
  const [a, b] = await Promise.all([service.voice.ingestTranscript(transcript), service.voice.ingestTranscript(transcript)])
  const id = a.openLoopsCreated[0]!.loopId
  assert.equal(b.openLoopsCreated[0]!.loopId, id)
  assert.equal(service.store.openLoops.listUnifiedLoops('alice').length, 1)
  const loop = service.store.openLoops.getUnifiedLoop(id)!
  assert.ok(loop.metadata.situationId)
  const episodes = () => service.store.rawDb.prepare('SELECT clean_digest, start_ts, stream_id FROM situation_episodes WHERE owner=?').all('alice')
  assert.equal(episodes().length, 1)
  assert.match(String(episodes()[0]!.clean_digest), /Alice.*我明天处理发布检查/u)
  assert.equal(episodes()[0]!.start_ts, at + 1200)
  assert.equal(episodes()[0]!.stream_id, 'meeting:release')

  assert.equal(service.store.openLoops.transitionState('alice', id, 'snoozed', { snoozeUntil: at + 3_600_000 }).ok, true)
  await service.voice.ingestTranscript(transcript)
  assert.equal(service.store.openLoops.getUnifiedLoop(id)?.unifiedState, 'snoozed')
  assert.equal(service.store.openLoops.resolveLoop('alice', id), true)
  service.close()
  service = host()
  await service.voice.ingestTranscript(transcript)
  assert.equal(episodes().length, 1)
  assert.equal(service.store.openLoops.getUnifiedLoop(id)?.unifiedState, 'done')
  const other = await service.voice.ingestTranscript({ ...transcript, owner: 'bob' })
  const otherId = other.openLoopsCreated[0]!.loopId
  assert.notEqual(otherId, id)
  assert.equal(service.store.openLoops.getUnifiedLoop(otherId)?.owner, 'bob')
  assert.equal(service.store.openLoops.getUnifiedLoop(id)?.unifiedState, 'done')
})

test('obligation evidence follows a ledger resolution even after the source snapshot is replayed', t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const iso = new Date(at).toISOString()
  const obligation = {
    id: 'release', direction: 'owe_other' as const, state: 'pending_me' as const, category: 'request',
    conclusion: 'Review release', systemOfRecord: 'chat', entityKey: 'release-channel', pendingSince: iso,
    evidence: [], streams: [], priority: 'P1' as const, priorityReason: 'due today', history: [],
  }
  store.saveObligation(obligation, iso, iso)
  const id = 'v2_ob:release'
  assert.equal(store.openLoops.transitionState('default', id, 'done', { nowMs: at + 1500 }).ok, true)
  store.saveObligation(obligation, iso, new Date(at + 6000).toISOString())
  const result = store.ledger('2026-12-09')
  assert.equal(result.pending_me.length, 0)
  assert.equal(result.done_today[0]?.id, 'release')
  assert.equal(result.done_today[0]?.priorityReason, 'due today')
})

test('a protected voice transcript never reaches the model, meeting graph or loop ledger', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let models = 0
  let meetings = 0
  const service = new VoicePackService({
    loopLedger: store.openLoops,
    onTranscript: async () => { meetings++ },
    getReadingModels: () => ({ decide: async () => { models++; throw new Error('unexpected model call') } }),
  })
  await assert.rejects(service.ingestTranscript({ ...transcript,
    segments: [{ ...transcript.segments[0]!, text: '我明天处理测试。password: fixture-only-value' }],
  }), /protected content/iu)
  assert.deepEqual([models, meetings, store.openLoops.listUnifiedLoops('alice').length], [0, 0, 0])
})
