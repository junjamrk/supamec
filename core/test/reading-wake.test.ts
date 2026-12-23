import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatRef } from '../domain.ts'
import { wakeReason } from '../reading/wake.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'
const stream = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'group_1' })
const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const at = '2026-12-23T10:15:00+08:00'

function reasons(texts: readonly string[]) {
  const store = new Store(':memory:')
  try {
    return texts.map(text => wakeReason(store, { owner, stream, text, at, now: Date.parse(at),
      timeZone: 'Asia/Shanghai', own: false, direct: false, mentions: [], account: me, replyToOwner: false }))
  } finally { store.close() }
}

describe('群消息唤醒', () => {
  it('闲聊里的到达时间不算期限，交给简报', () => {
    const chatter = ['我十分钟后到', '外卖半小时后到', '两小时后下楼抽烟', '五分钟后楼下集合喝咖啡',
      '15分钟后到楼下，先占座', '今天中午吃啥']
    assert.deepEqual(reasons(chatter), chatter.map(() => 'briefing'))
  })

  it('真的说了期限仍然立刻送判', () => {
    assert.deepEqual(reasons(['十分钟后截止', '还有 2 小时内完成', '半小时内截止', '今天中午前交件', '要在 10:48 之前提交']),
      ['deadline', 'deadline', 'deadline', 'deadline', 'deadline'])
  })
})
