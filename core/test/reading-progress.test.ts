import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ChatItem, ChatLine } from '../derive/chat-intake.ts'
import { formatRef, type Ref } from '../domain.ts'
import { completed, progressAction } from '../reading/progress.ts'

const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
const stranger = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'other' })
const anchor = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm1' })
const event = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm2' })

function makeItem(id = 'card', conclusion = '蓝桥合同'): ChatItem {
  return {
    anchor,
    peer,
    urgency: 'normal',
    data: {
      id,
      state: 'waiting_other',
      direction: 'owed_by_other',
      conclusion,
      pendingSince: '2026-12-10T07:00:00Z',
    },
  } as unknown as ChatItem
}

describe('办完护栏 (D1/D2 逐字引文与责任人结构校验)', () => {
  it('缺少原话逐字引文或跨消息伪造引文时一律拒绝关单', () => {
    const line: ChatLine = {
      id: event, authorKind: 'human', own: false, text: '蓝桥合同已经签完发你了', author: peer,
      at: '2026-12-10T09:00:00Z', mentions: [],
    }
    const ref = { item: 'card', event: anchor as Ref, scope: 'lane', version: 'v1' }
    assert.equal(progressAction(line, { type: 'choice', choice: 'done', probabilities: null }, ref, [makeItem()]), undefined)
    assert.equal(
      progressAction(line, {
        type: 'choice', choice: 'done', probabilities: null,
        citations: [{ itemId: event, quote: '原文里不存在的句子' }],
      }, ref, [makeItem()]),
      undefined,
    )
    assert.equal(
      progressAction(line, {
        type: 'choice', choice: 'done', probabilities: null,
        citations: [{ itemId: anchor, quote: '蓝桥合同' }],
      }, ref, [makeItem()]),
      undefined,
    )
  })

  it('非责任人发言或多张同分候选歧义时拒绝误关单', () => {
    const ref = { item: 'card', event: anchor as Ref, scope: 'lane', version: 'v1' }
    const wrongSpeaker: ChatLine = {
      id: event, authorKind: 'human', own: false, text: '发你了', author: stranger,
      at: '2026-12-10T09:00:00Z', mentions: [],
    }
    assert.equal(
      progressAction(wrongSpeaker, {
        type: 'choice', choice: 'done', probabilities: null,
        citations: [{ itemId: event, quote: '发你了' }],
      }, ref, [makeItem()]),
      undefined,
    )

    const ambiguousLine: ChatLine = {
      id: event, authorKind: 'human', own: false, text: '发你了', author: peer,
      at: '2026-12-10T09:00:00Z', mentions: [],
    }
    const secondAnchor = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm3' })
    const secondItem = { ...makeItem('card2', '周报数据'), anchor: secondAnchor } as unknown as ChatItem
    assert.equal(
      progressAction(ambiguousLine, {
        type: 'choice', choice: 'done', probabilities: null,
        citations: [{ itemId: event, quote: '发你了' }],
      }, ref, [makeItem(), secondItem]),
      undefined,
    )
  })

  it('completed() 拦截疑问句、空串与超长文本；明确逐字引文正常关单', () => {
    assert.equal(completed(''), false)
    assert.equal(completed('传给你了吗？'), false)
    assert.equal(completed('Did you send it?'), false)
    assert.equal(completed('发你了'), true)

    const line: ChatLine = {
      id: event, authorKind: 'human', own: false, text: '蓝桥合同已签好发你了。', author: peer,
      at: '2026-12-10T09:00:00Z', mentions: [],
    }
    const ref = { item: 'card', event: anchor as Ref, scope: 'lane', version: 'v1' }
    const res = progressAction(line, {
      type: 'choice', choice: 'done', probabilities: null,
      citations: [{ itemId: event, quote: '蓝桥合同已签好发你了' }],
    }, ref, [makeItem()])
    assert.equal(res?.kind, 'resolution')
    assert.equal(res?.refersTo, 'card')
    assert.equal(res?.quote, '蓝桥合同已签好发你了')
  })
})
