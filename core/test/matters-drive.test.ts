import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

/**
 * These run the real Core over a loopback chat source and a stand-in agent program, and touch it only
 * through its HTTP API, the way the clients do. Nothing here inserts a matter, a line or a timer.
 */
const fixture = new URL('../../scripts/twin-direction/fixture.mjs', import.meta.url).href
const driver = new URL('../../scripts/session-model/demo-driver.mjs', import.meta.url).href

interface Card { id: string; title: string; state: string; readiness: string; waitingFor: string[]; frameId?: string
  actionVersion: string; dueAt?: string; progress?: { event: string } }
interface Canvas { version: string; positions: Record<string, { x: number; y: number }>; cards: Card[]; frames: { id: string; cards: string[] }[]
  lines: { from: string; to: string; kind: string; origin: string }[] }
interface Demo {
  api(path: string, method?: string, body?: unknown, status?: number): Promise<any>
  command(name: string): Promise<void>
  configure(config: { reply?: string; labels?: Record<string, unknown> }): void
  incoming(text: string, room?: string, advance?: number): Promise<unknown>
  work(): { event: string; deep_at: number | null; resolved_at: number | null; judged_at: number | null; deep_wait: string | null }[]
  rows(sql: string): Record<string, unknown>[]
  history(): any[]
  db: { prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[]; get(...args: unknown[]): Record<string, unknown> | undefined } }
}

async function drive(run: (ctx: Demo & {
  board(): Promise<Canvas>
  card(title: string): Promise<Card>
  say(text: string, labels: Record<string, unknown>, room?: string): Promise<string>
  matter(id: string): Record<string, unknown>
  until<T>(check: () => T | false | undefined | Promise<T | false | undefined>, label: string, ms?: number): Promise<T>
}) => Promise<void>) {
  const { demo } = await import(fixture)
  const { until } = await import(driver)
  await demo(async (ctx: Demo) => {
    const board = () => ctx.api('canvas') as Promise<Canvas>
    await run({ ...ctx, board, until,
      card: async title => {
        const found = (await board()).cards.find(c => c.title === title)
        assert.ok(found, `no card titled ${title}`)
        return found
      },
      say: async (text, labels, room) => {
        ctx.configure({ labels })
        const index = ctx.work().length
        await ctx.incoming(text, room)
        return until(() => {
          const row = ctx.work()[index]
          return row && (row.deep_at || row.resolved_at || row.deep_wait) ? row.event : undefined
        }, 'reading ' + text)
      },
      matter: id => {
        const row = ctx.db.prepare('SELECT * FROM matters WHERE matter_id=?').get(id)
        assert.ok(row, 'the matter ledger has no row for this card')
        return row
      },
    })
  }, ['--standard-briefing'])
}

const quiet = { needs_owner: false, commitment: false, should_speak: false }

describe('matters through a running Core', { concurrency: false }, () => {
  it('undoing a wrong "done" reopens the matter and holds what waited on it', async () => {
    await drive(async ({ api, say, card, matter, until }) => {
      const colour = '展厅色板我明天发你。', wall = '收到色板后，墙面定蓝色可以吗？'
      await say(colour, { commitment: true })
      const first = await card(colour)
      assert.equal(matter(first.id).status, 'waiting_other')
      await say(wall, { needs_owner: true, should_speak: true, same_matter: 'A', relation: 'wait_A' })
      assert.deepEqual((await card(wall)).waitingFor, [first.id])

      const event = await say('发你了', { ...quiet, same_matter: 'B', progress: 'done' })
      const done = await card(colour)
      assert.equal(done.state, 'done')
      assert.equal(matter(first.id).status, 'resolved')
      assert.equal((await card(wall)).readiness, 'ready')

      const undo = { action: 'undo_progress', event, requestId: crypto.randomUUID(), baseVersion: done.actionVersion }
      const restored = await api('obligations/' + first.id + '/actions', 'POST', undo)
      assert.equal(restored.state, 'waiting_other')
      assert.equal(matter(first.id).status, 'waiting_other')
      assert.equal(matter(first.id).resolved_at_ms, null)
      const held = await card(wall)
      assert.equal(held.readiness, 'waiting')
      assert.deepEqual(held.waitingFor, [first.id])
      const drafts = async () => (await api('canvas')).cards.find((c: Card) => c.id === held.id).evidence
        .filter((e: { kind: string }) => e.kind === 'draft')
      await until(async () => (await drafts()).length === 0, 'the dependent draft is withdrawn')
    })
  })

  it('the canvas, the ledger and the briefing agree on a clue the agent joined, and on what the owner took out', async () => {
    await drive(async ({ api, say, board, card, matter, until }) => {
      const request = '请核对蓝桥合同的付款条款。', more = '蓝桥合同今天能寄出吗？'
      await say('<@UDEMO> ' + request, { needs_owner: true }, 'group')
      await say(more, { needs_owner: true, same_matter: 'A' })
      const first = (await board()).cards.find(c => c.title.includes(request))!, second = await card(more)
      const settled = await until(async () => {
        const seen = await board()
        return seen.frames.some(f => f.cards.includes(first.id) && f.cards.includes(second.id)) && seen
      }, 'the two rooms share one box')
      const box = settled.frames.find(f => f.cards.includes(first.id))!
      for (const id of [first.id, second.id]) assert.equal(matter(id).clue_frame_id, box.id)

      const digest = await api('digest/latest')
      const groups = (digest.clueGroups ?? digest.unified_briefing?.clueGroups ?? []) as { clueId: string; items: { id: string }[] }[]
      assert.deepEqual(groups.find(g => g.clueId === box.id)?.items.map(i => i.id).sort(), [first.id, second.id].sort())

      const out = await api('canvas/actions', 'POST', { action: 'detach', card: second.id, frameId: box.id,
        requestId: crypto.randomUUID(), baseVersion: settled.version }) as Canvas
      assert.ok(!out.frames.some(f => f.cards.includes(second.id)))
      assert.equal(matter(second.id).clue_frame_id, null)
      const back = await api('canvas/actions', 'POST', { action: 'restore', card: second.id,
        requestId: crypto.randomUUID(), baseVersion: out.version }) as Canvas
      assert.ok(back.frames.some(f => f.cards.includes(first.id) && f.cards.includes(second.id)))
      assert.equal(matter(second.id).clue_frame_id, box.id)
    })
  })

  it('keeps where the owner put a card, without making other edits stale', async () => {
    await drive(async ({ api, command, say, board, card }) => {
      await say('请看一下展厅报价。', { needs_owner: true })
      const { id } = await card('请看一下展厅报价。'), before = await board()
      await api('canvas/positions', 'PUT', { positions: { [id]: { x: 320, y: 48 } } })
      await command('restart')
      const after = await board()
      assert.deepEqual(after.positions, { [id]: { x: 320, y: 48 } })
      assert.equal(after.version, before.version)
      await api('canvas/positions', 'PUT', { positions: {}, reset: true })
      assert.deepEqual((await board()).positions, {})
      await api('canvas/positions', 'PUT', { positions: { [id]: { x: 'left', y: 0 } } }, 400)
    })
  })

  it('offers several matters from elsewhere, and joins the one the agent picks without splitting a box', async () => {
    await drive(async ({ say, board, card, history, matter, until }) => {
      await say('<@UDEMO> 请核对蓝桥合同的付款条款。', { needs_owner: true }, 'group')
      await say('<@UDEMO> 蓝桥合同的附件也请看一下。', { needs_owner: true, same_matter: 'none' }, 'group')
      const question = '蓝桥合同今天能寄出吗？'
      await say(question, { needs_owner: true, same_matter: 'B' })
      const evidence = history().flatMap(p => p.items ?? []).map(i => JSON.parse(i.evidence)).find(e => e.text === question)
      assert.ok(evidence.A && evidence.B, 'both group requests were offered')
      const picked = (await board()).cards.find(c => evidence.B.includes(c.title.replace('<@UDEMO> ', '')) || c.title === evidence.B)!
      const mine = await card(question)
      await until(async () => matter(mine.id).clue_frame_id === matter(picked.id).clue_frame_id, 'joined the picked one')
    })
  })
})
