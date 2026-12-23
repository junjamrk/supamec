import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { VirtualClock } from '../../core/clock.ts'
import { Store } from '../../core/storage/store.ts'
import { migrate } from '../../core/storage/migrate.ts'
import { MIGRATIONS } from '../../core/storage/migrations/index.ts'

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const file = join(process.env.MEC_STATE_DIR, 'restart.db')
  const db = new DatabaseSync(file)
  migrate(db, MIGRATIONS.filter(m => Number(m.id.slice(0,3)) < 88))
  db.exec(`
    INSERT INTO runs(run_id,owner,title,state,created_at,updated_at) VALUES('r','owner','older','running',1,1);
    INSERT INTO sessions(session_id,run_id,kind,runtime_id,role,cwd,sandbox_tier,boot_epoch,state,created_at,updated_at)
      VALUES('old','r','chief','internal','chief','/tmp','seatbelt_ro','initial','waiting',1,1);
    INSERT INTO durable_transcript(session_id,seq,role,content,created_at)
      VALUES('old',1,'user','原始提问',1),('old',2,'assistant','原始回答',2);
  `)
  migrate(db, MIGRATIONS)
  migrate(db, MIGRATIONS)
  assert.equal(db.prepare("SELECT context_nonce FROM sessions WHERE session_id='old'").get().context_nonce, null)
  db.close()
  const requests = []
  const clock = new VirtualClock('2026-12-21T08:00:00.000Z')
  const question = '恢复本轮'
  async function run(index) {
    const store = new Store(file)
    try {
      const model = {
        model: 'test',
        async turn(req) {
          requests.push(req)
          if (index === 1) throw new Error('断线')
          return { model: 'test', text: '恢复成功', latencyMs: 0, toolCalls: [],
            usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
        },
      }
      const chief = new ChiefAgent(model, undefined, () => clock.now().getTime())
      await chief.ask({ sessionId: 'old', question }, {
        owner: 'owner', origin: 'owner_local', store, clock,
        memoryRouter: { async assemblePromptContext() {
          return { promptText: '检索结果版本' + index, citations: [] }
        } },
      })
      assert.equal(requests.length, index)
      const saved = store.rawDb.prepare("SELECT context_nonce FROM sessions WHERE session_id='old'").get().context_nonce
      assert.match(saved, /^[a-f0-9]{32}$/)
      assert(requests.at(-1).messages.at(-1).content.includes('nonce="' + saved + '"'))
      assert.deepEqual(store.harness.loadTranscript('old').map(m => m.content),
        ['原始提问', '原始回答', question, ...(index === 2 ? ['恢复成功'] : [])])
      return saved
    } finally { store.close() }
  }
  const nonce = await run(1)
  await clock.advanceBy(1000)
  assert.equal(await run(2), nonce)
  assert.deepEqual(requests[0].messages, requests[1].messages)
  assert.equal(requests[0].messages[0].content, '原始提问')
  assert.equal(requests[0].messages[1].content, '原始回答')
  assert(requests[1].messages.at(-1).content.includes('检索结果版本1'))
  assert(!JSON.stringify(requests[1]).includes('检索结果版本2'))
  console.log('通过。087 旧会话升级两次，原问答不变。首轮断线，重开后复用原上下文和围栏，只有一组新问答。')
}
await main()
