// Chat triage on a source installed from the market fills each to-do's counterparty with the
// account-qualified participant reference, and the desk groups to-dos by that reference, never by name.
// Two Slack accounts in the fixture are both named 苏晴. The model is recorded (chat-fixture.mjs).
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'
import { buildDeskSnapshot } from '../../clients/supamec-web/public/data/desk-model.js'
import { indexSessions } from '../../clients/supamec-web/public/data/session-model.js'
import { localState } from '../../clients/supamec-web/public/data/local-state.js'

const participant = id => 'ref:slack/TDEMO/participant/' + id
const dm = 'ref:slack/TDEMO/conversation/DSUQING'
const channel = 'ref:slack/TDEMO/conversation/CLAUNCH'

await withDemo(['--verify-sources', '--chat-triage'], async ({ api, command }) => {
  const storage = new Map()
  globalThis.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }
  await api('sources/slack.user/install', 'POST', {})
  await until(async () => (await api('sessions')).sessions.some(s => s.source?.id === 'slack' && s.kind === 'group'), 'Slack sessions')
  await sleep(1000)
  await command('dm')
  await command('triage-group')
  // The demo sets idleFlushMs to 200 ms, so a batch is classified shortly after its last message.
  const chats = async () => ((await api('ledger')).pending_me ?? []).filter(item => item.systemOfRecord === 'chat')
  await until(async () => (await chats()).length === 5, 'five triaged to-dos', 200_000)
  const ledger = await api('ledger')
  const items = ledger.pending_me.filter(item => item.systemOfRecord === 'chat')
  const by = Object.fromEntries(items.map(item => [item.conclusion, [item.counterparty, item.streams]]))
  assert.deepEqual(by, {
    核对发布清单版本号: [{ ref: participant('USUQING'), name: '苏晴' }, [dm]],
    确认发布说明链接: [{ ref: participant('USUQING'), name: '苏晴' }, [dm]],
    查看灰度看板告警: [{ ref: participant('USUQING2'), name: '苏晴' }, [channel]],
    确认告警阈值: [{ ref: participant('USUQING2'), name: '苏晴' }, [channel]],
    确认回滚方案: [{ ref: participant('USUQING'), name: '苏晴' }, [channel]],
  })
  console.log('PASS five to-dos from live Slack messages carry account-qualified participant references; two accounts share the name 苏晴')

  const { owner } = items[0]
  const local = localState(owner, 'local')
  const sessions = indexSessions((await api('sessions')).sessions)
  const groups = pending => {
    const raw = {
      owner, ledger: { ...ledger, pending_me: pending }, sessions, harness: { runs: [] }, fetchedAt: Date.now(),
      knowledge: {}, notifications: [], rules: [], clues: [], briefings: [],
    }
    const conclusions = new Map(pending.map(item => [item.id, item.conclusion]))
    return buildDeskSnapshot(raw, local.read()).episodes
      .map(episode => episode.memberIds.filter(id => conclusions.has(id)).map(id => conclusions.get(id)).sort())
      .filter(members => members.length).sort((a, b) => a[0].localeCompare(b[0]))
  }
  const expected = [['确认告警阈值', '查看灰度看板告警'], ['确认发布说明链接', '核对发布清单版本号'], ['确认回滚方案']]
    .map(list => list.sort()).sort((a, b) => a[0].localeCompare(b[0]))
  assert.deepEqual(groups(items), expected)
  console.log('PASS the desk groups by account and conversation: same name, different account stays apart')

  // Renaming changes nothing; changing only the reference regroups.
  const renamed = items.map(item => ({ ...item, counterparty: { ...item.counterparty, name: item.conclusion } }))
  assert.deepEqual(groups(renamed), expected)
  const merged = items.map(item => item.counterparty.ref === participant('USUQING2')
    ? { ...item, counterparty: { ...item.counterparty, ref: participant('USUQING') } } : item)
  assert.deepEqual(groups(merged).find(list => list.includes('确认回滚方案')), ['确认告警阈值', '确认回滚方案', '查看灰度看板告警'].sort())
  console.log('PASS grouping follows the reference alone: new names keep the groups, one shared reference joins them')
})
