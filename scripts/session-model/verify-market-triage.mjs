// Installing a source from the market is all chat triage needs: requests in its conversations reach the to-do
// ledger with no per-room configuration, as soon as the configured idle flush allows, and uninstalling the source
// takes them out. The model is recorded (chat-fixture.mjs); nothing is configured, labelled or confirmed.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

const dm = 'ref:slack/TDEMO/conversation/DSUQING'
const channel = 'ref:slack/TDEMO/conversation/CLAUNCH'

await withDemo(['--verify-sources', '--chat-triage'], async ({ api, command }) => {
  const chats = async () => ((await api('ledger')).pending_me ?? []).filter(item => item.systemOfRecord === 'chat')
  assert.deepEqual(await chats(), [])
  await api('sources/slack.user/install', 'POST', {})
  await until(async () => (await api('sessions')).sessions.some(s => s.source?.id === 'slack' && s.kind === 'group'), 'Slack sessions')
  await sleep(1000)
  const started = Date.now()
  await command('dm')
  await command('triage-group')
  // The demo sets idleFlushMs to 200 ms. Ignoring it, the batch would wait 120 s after the last message.
  const items = await until(async () => {
    const found = await chats()
    return found.length === 5 && found
  }, 'five to-dos from the installed source', 30_000)
  const elapsed = Date.now() - started
  assert(items.every(item => item.streams.length === 1 && [dm, channel].includes(item.streams[0])), JSON.stringify(items))
  assert.equal((await api('sources')).items.find(s => s.id === 'slack.user').triage, undefined)
  console.log('PASS installing the Slack source put both conversations in triage: 5 to-dos in', elapsed, 'ms, nothing configured')

  // Lanes are made when the installed source registers its conversations, so they come back after a restart.
  await command('restart')
  await until(async () => (await chats()).length === 5, 'the same to-dos after a restart', 30_000)
  console.log('PASS after a restart the installed source brought its conversations and to-dos back')

  await api('sources/slack.user/disconnect', 'POST', {})
  await until(async () => (await chats()).length === 0, 'to-dos gone after uninstalling', 15_000)
  console.log('PASS uninstalling the source took its to-dos out of the ledger')
})

// The non-first-party provider is named "offline-fixture". The policy error must take precedence
// over the name, with no fallback, no model transport, and only one refusal logged per source.
await withDemo(['--verify-sources', '--chat-triage', '--triage-party=third'], async ({ api, command, rows, stderr }) => {
  const chats = async () => ((await api('ledger')).pending_me ?? []).filter(item => item.systemOfRecord === 'chat')
  const source = async () => (await api('sources')).items.find(s => s.id === 'slack.user')
  await api('sources/slack.user/install', 'POST', {})
  await until(async () => (await api('sessions')).sessions.some(s => s.source?.id === 'slack' && s.kind === 'group'), 'Slack sessions')
  const refused = await until(async () => (await source()).triage, 'the refusal on the source record', 30_000)
  assert.deepEqual(refused, { state: 'refused', reason: 'model_not_first_party' })
  const refusedRows = () => rows("SELECT anchor, recorded_at FROM observe_decisions WHERE kind = 'sensitivity_blocked' ORDER BY anchor")
  const waiting = () => rows('SELECT event, retry_at FROM chat_work WHERE done = 0 ORDER BY event')
  const initial = refusedRows()
  assert(initial.length > 0)
  await command('dm')
  await command('triage-group')
  await command('dm')
  await until(() => waiting().length === 8, 'all waiting messages', 15_000)
  // Let the 200 ms idle flush pass. Deduplication could mask a retry in the row count, so check the timestamps.
  await sleep(1000)
  assert.deepEqual(refusedRows().filter(row => initial.some(old => old.anchor === row.anchor)), initial)
  assert.deepEqual(await chats(), [])
  const logged = stderr().split('\n').filter(line => line.includes('Chat triage refused for slack: model_not_first_party'))
  assert.equal(logged.length, 1, stderr())
  assert.doesNotMatch(stderr(), /Unexpected third-party triage transport call/)
  assert.equal(rows('SELECT COUNT(*) AS n FROM dead_letter_batches')[0].n, 0)
  const queued = waiting()
  assert.equal(queued.length, 8)
  assert(queued.every(row => row.retry_at === 0))
  console.log('PASS model_not_first_party: one refusal log, zero transport calls, 8 messages waiting, no retries or dead letters')

  await command('triage-first-party')
  await command('restart')
  const snapshot = async () => (await chats()).map(({ id, conclusion, evidence }) => ({
    id, conclusion, events: evidence.filter(row => row.kind === 'event').map(row => row.ref).sort(),
  })).sort((a, b) => a.id.localeCompare(b.id))
  await until(async () => (await chats()).length === 6 && waiting().length === 0, 'the waiting messages triaged', 30_000)
  const triaged = await snapshot()
  assert.equal((await source()).triage, undefined)
  assert.equal(new Set(triaged.map(row => row.id)).size, 6)
  assert.equal(new Set(triaged.flatMap(row => row.events)).size, 6)
  assert(triaged.every(row => row.events.length === 1 && queued.some(q => q.event === row.events[0])))
  assert.deepEqual(triaged.map(row => row.conclusion).sort(), [
    '核对发布清单版本号', '确认发布说明链接', '确认发布说明链接', '查看灰度看板告警', '确认告警阈值', '确认回滚方案',
  ].sort())
  console.log('PASS first-party restart: 6 requests from the queue became 6 to-dos and triage cleared', JSON.stringify(triaged))
  await command('restart')
  await until(async () => (await chats()).length === triaged.length, 'the same to-dos after another restart', 30_000)
  await sleep(1000)
  assert.deepEqual(await snapshot(), triaged)
  assert.deepEqual(waiting(), [])
  assert.equal((await source()).triage, undefined)
  console.log('PASS second restart: exactly the same six to-do IDs and evidence, no duplicate or pending work')
}, { stderr: true })
