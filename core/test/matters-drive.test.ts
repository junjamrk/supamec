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
interface Canvas { version: string; cards: Card[]; frames: { id: string; cards: string[] }[]
  lines: { from: string; to: string; kind: string; origin: string }[] }
interface Demo {
  api(path: string, method?: string, body?: unknown, status?: number): Promise<any>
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
  until<T>(check: () => T | Promise<T>, label: string, ms?: number): Promise<NonNullable<T>>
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
          return row && (row.deep_at || row.resolved_at || row.deep_wait) && row.event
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
})
