import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Ref } from '../domain.ts'
import { probeSchema } from '../ports.ts'
import type { Gap, UserSessionConnector } from '../ports.ts'

// Each factory supplies a fresh recording and names facts known from that recording.
export interface ContractScenario {
  connector: UserSessionConnector
  advanceBy(ms: number): Promise<void>
  pageStream: Ref
  events: { id: Ref, at: string }[]
  gap: Gap
  window: { from: string, to: string, ids: Ref[] }
  tickToFirst: number
  tickToRest: number
}
type ReadScenario=Pick<ContractScenario,'connector'|'advanceBy'|'tickToFirst'|'tickToRest'|'pageStream'|'window'|'gap'>
export function runReadConnectorContract(name:string,factory:()=>ReadScenario|Promise<ReadScenario>) {
  describe(name, {timeout:5000},()=>{
    it('keeps the identity stable and enumerates multiple stream pages', async () => {
      const { connector } = await factory()
      const first = await connector.me()
      assert.equal(first.owner.split('/')[2], 'participant')
      assert.ok(first.grantVersion)
      assert.deepEqual(await connector.me(), first)
      const page = await connector.streams()
      assert.ok(page.items.length && page.next)
      const next = await connector.streams(page.next)
      assert.ok(next.items.length)
      assert.ok(next.items.every(ref => !page.items.includes(ref)))
      for (const ref of page.items) assert.ok(probeSchema.safeParse(await connector.probe(ref)).success)
    })
    it('paginates a closed history window and reports its gap', async () => {
      const { connector, pageStream, window, gap, advanceBy, tickToFirst, tickToRest } = await factory()
      await advanceBy(tickToFirst + tickToRest)
      const ids: Ref[] = [], gaps: Gap[] = []
      let page: string | undefined, pages = 0
      do {
        const result = await connector.backfill(pageStream, window.from, window.to, page)
        ids.push(...result.items.map(row => row.id))
        gaps.push(...result.gaps)
        page = result.next
        pages++
      } while (page)
      assert.ok(pages > 1)
      assert.deepEqual(ids, window.ids)
      assert.ok(gaps.some(g => g.from === gap.from && g.to === gap.to && g.reason === gap.reason))
    })
  })
}
export function runConnectorContract(name: string, factory: () => ContractScenario | Promise<ContractScenario>) {
  runReadConnectorContract(name+' reads',factory)
  describe(name, { timeout: 5000 }, () => {
    it('waits for event time, preserves order and resumes strictly after a cursor', async () => {
      const { connector, advanceBy, events, tickToFirst, tickToRest } = await factory()
      const firstReader = connector.watch()[Symbol.asyncIterator]()
      let arrived = false
      const pending = firstReader.next().then(item => { arrived = true; return item })
      await advanceBy(tickToFirst - 1)
      assert.equal(arrived, false)
      await advanceBy(1)
      const first = await pending
      assert.ok(!first.done && first.value.cursor)
      assert.equal(first.value.id, events[0]!.id)
      await firstReader.return?.()
      const resumed = connector.watch(first.value.cursor)[Symbol.asyncIterator]()
      await advanceBy(tickToRest)
      for (const expected of events.slice(1)) {
        const item = await resumed.next()
        assert.ok(!item.done)
        assert.deepEqual([item.value.id, item.value.occurredAt], [expected.id, expected.at])
      }
      await resumed.return?.()
    })
    it('applies a key once, streams its owner echo, reconciles and revokes', async () => {
      const { connector, pageStream, window } = await factory()
      const { grantVersion, owner } = await connector.me()
      const op = { kind: 'send', text: 'synthetic contract echo' } as const
      const results = await Promise.all([1, 2].map(() => connector.write(pageStream, op, 'key-1', grantVersion)))
      const result = results[0]!
      assert.equal(result.state, 'confirmed')
      assert.deepEqual(results[1], result)
      assert.deepEqual(await connector.reconcile('key-1'), result)
      const reader = connector.watch()[Symbol.asyncIterator]()
      const echo = await reader.next()
      assert.ok(!echo.done && echo.value.isSelf)
      assert.equal(echo.value.author, owner)
      assert.equal(echo.value.id, result.receipt)
      await reader.return?.()
      const history = await connector.backfill(pageStream, window.from, echo.value.occurredAt)
      assert.deepEqual(history.items.map(row => row.id), [result.receipt])
      assert.equal(history.next, undefined)
      await connector.revoke()
      assert.equal((await connector.status()).link, 'revoked')
      for (const key of ['key-1', 'key-2']) assert.equal((await connector.write(pageStream, op, key, grantVersion)).state, 'denied')
      assert.deepEqual(await connector.reconcile('key-1'), result)
    })
  })
}
