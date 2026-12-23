import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatRef } from '../domain.ts'
import { wakeReason, watchInstruction } from '../reading/wake.ts'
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

describe('关注词', () => {
  const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
  const withStore = (run: (store: Store) => void) => {
    const store = new Store(':memory:')
    try { run(store) } finally { store.close() }
  }
  const wake = (store: Store, text: string, author = me) => wakeReason(store, { owner, stream, text, at,
    now: Date.parse(at), timeZone: 'Asia/Shanghai', own: false, direct: false, mentions: [], account: me,
    author, replyToOwner: false })

  it('去掉“一下”“的事”这类填充词再保存', () => {
    withStore(store => {
      assert.equal(watchInstruction(store.rawDb, owner, '帮我盯一下报价的事'), '会留意「报价」。说“不再盯报价”就能取消。')
      assert.equal(watchInstruction(store.rawDb, owner, '留意一下李伟的消息'), '会留意「李伟」。说“不再盯李伟”就能取消。')
      assert.equal(watchInstruction(store.rawDb, owner, '帮我盯着点合同进展'), '会留意「合同」。说“不再盯合同”就能取消。')
      assert.equal(watchInstruction(store.rawDb, owner, '盯住蓝桥'), '会留意「蓝桥」。说“不再盯蓝桥”就能取消。')
      assert.deepEqual(['报价出来了，比上周高 10%', '合同对方已经退回来了', '李伟说他明天请假', '蓝桥清单有变']
        .map(text => wake(store, text)), ['watch', 'watch', 'watch', 'watch'])
    })
  })

  it('认不出要盯的名字就不保存', () => {
    withStore(store => {
      assert.equal(watchInstruction(store.rawDb, owner, '盯住'), '没有设置关注词。请说清楚要盯的名字。')
      assert.equal(watchInstruction(store.rawDb, owner, '盯着点'), '没有设置关注词。请说清楚要盯的名字。')
      assert.equal(watchInstruction(store.rawDb, owner, '列出关注的词'), '现在没有关注词。')
    })
  })

  it('盯人时，这个人自己发的消息也要送判', () => {
    withStore(store => {
      store.participant({ ref: peer, displayName: '李伟', kind: 'human' }, at)
      watchInstruction(store.rawDb, owner, '留意一下李伟的消息')
      assert.equal(wake(store, '明天请假', peer), 'watch')
      assert.equal(wake(store, '明天请假'), 'briefing')
    })
  })
})
