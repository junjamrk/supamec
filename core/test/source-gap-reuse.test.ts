import assert from 'node:assert/strict'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import type { Change, Ref } from '../domain.ts'
import type { Page } from '../ports.ts'
import { SourceRunner } from '../sources.ts'
import { Store } from '../storage/store.ts'
import { at, dir, message, stream } from './fixture.ts'

const alpha = stream('alpha')
const lost = { from: at(1), to: at(3), reason: 'synthetic history unavailable' }
const rows = [1, 2, 240].map((second): Change => ({
  id: message(`gap-test-${second}`), cursor: `history-${second}`, occurredAt: at(second),
  stream: alpha, kind: 'message.created', author: 'ref:sim/lab/participant/unit-1',
  authorKind: 'human', isSelf: false, content: { blocks: [{ type: 'system', text: `synthetic ${second}` }] },
}))

class GapReplay extends ReplayConnector {
  repaired = false
  failPage = false
  calls: { stream: Ref, from: string, to: string }[] = []

  override async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    this.calls.push({ stream, from, to })
    if (stream !== alpha) return { items: [], gaps: [] }
    if (this.failPage && page && from === lost.from) throw new Error('synthetic second page unavailable')
    const visible = rows.filter(row => row.occurredAt >= from && row.occurredAt <= to &&
      (this.repaired || row.occurredAt > lost.to))
    const offset = Number(page ?? 0)
    const gaps = this.repaired || lost.from > to || lost.to < from ? [] : [{
      ...lost, from: from > lost.from ? from : lost.from, to: to < lost.to ? to : lost.to,
    }]
    return { items: visible.slice(offset, offset + 1), gaps,
      next: offset + 1 < visible.length ? String(offset + 1) : undefined }
  }
}

it('merges overlapping gap reasons per stream and clips a gap at the forward window', t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  for (const [from, to, reason] of [[1, 5, 'a'], [3, 7, 'b'], [50, 65, 'a']] as const) {
    store.gap('replay', alpha, { from: at(from), to: at(to), reason }, at(120))
  }
  store.gap('replay', stream('beta'), { from: at(20), to: at(30), reason: 'b' }, at(120))
  assert.deepEqual(store.gapWindowsBefore('replay', alpha, at(60)), [
    { from: at(1), to: at(7) }, { from: at(50), to: at(59.999) },
  ])
})

for (const partialFailure of [false, true]) {
  it(`recovers only the old stream gap at +241s and preserves the new cursor (page failure: ${partialFailure})`, async t => {
    const clock = new VirtualClock(at(120))
    const store = new Store(':memory:')
    const connector = new GapReplay(dir, clock)
    const seen: Ref[] = []
    const runner = new SourceRunner('replay', connector, clock, store, event => {
      if (event.type === 'change.ingested') seen.push(event.data.id)
    })
    t.after(async () => { await runner.stop(); store.close() })
    await runner.start()
    assert.deepEqual(runner.status().gaps, [{ ...lost, stream: alpha }])
    connector.setLink('offline')
    await runner.refresh()
    await clock.advanceBy(121_000)
    connector.calls.length = 0
    connector.repaired = true
    connector.failPage = partialFailure
    connector.setLink('online')
    await runner.refresh()

    if (partialFailure) {
      assert.deepEqual(runner.status().gaps, [{ ...lost, stream: alpha }])
      assert.match(runner.status().error ?? '', /second page unavailable/)
      connector.failPage = false
      await runner.refresh()
    }
    assert.deepEqual(runner.status().gaps, [])
    const historical = connector.calls.filter(call => call.from < at(60))
    assert.ok(historical.length >= 2)
    for (const call of historical) assert.deepEqual(call, { stream: alpha, from: lost.from, to: lost.to })
    assert.deepEqual({ ...store.checkpoint('replay', alpha) }, { cursor: 'history-240', source_updated_at: at(241) })
    assert.equal(store.checkpoint('replay')?.cursor, 'w4')
    for (const row of rows) assert.equal(seen.filter(id => id === row.id).length, 1)
  })
}
