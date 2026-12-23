import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ChatItem, ChatLine } from '../derive/chat-intake.ts'
import { formatRef, type Ref } from '../domain.ts'
import { completed, progressAction } from '../reading/progress.ts'

const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
const anchor = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm1' })
const event = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm2' })

// 最坏输入：判断方对每条都报「办完」，再看代码护栏是否仍然拦得住。
function closes(text: string, conclusion = '合同') {
  const line: ChatLine = { id: event, authorKind: 'human', own: false, text, author: peer, at: '2026-12-10T09:00:00Z',
    mentions: [] }
  const item = { anchor, peer, data: { id: 'card', state: 'waiting_other', direction: 'owed_by_other',
    conclusion, pendingSince: '2026-12-10T07:00:00Z' } } as unknown as ChatItem
  return progressAction(line, { type: 'choice', choice: 'done', probabilities: null },
    { item: 'card', event: anchor as Ref, scope: 'lane', version: 'v1' }, [item])?.kind === 'resolution'
}

const refused: Record<string, readonly string[]> = {
  否定: ['不用发你了', '那我不发你了', '就不发你了，自己看群文件', '不给你了', '这个不用给你了', '取消了，不发你了',
    '不再发给你了', '懒得发你了', '别处理完了再说', '发你了解一下', '给你了解一下'],
  将来: ['十分钟后发你了', '今晚八点发你了', '周五发你了', '晚点发你了', '晚些时候发给你了', '回头发给你了',
    '下班前发你了', '到时候发你了', '过两天发你了', '改天发给你了', '今天搞定', '周五搞定', '明早搞定',
    '这周搞定', '两天搞定', '月底办结', '三天内处理完', '今天内处理完', '下周一签完', '周五前处理完',
    '必须今天处理完', '我要发你了', '要签完了', '已安排明天寄出', '已确认下周五交付', '已完成初稿，终稿明天',
    '十点前搞定', '三点搞定', '下午搞定', '晚上搞定', '中午搞定'],
  有条件: ['签完了发我', '处理完了叫我', '搞定了告诉我一声', '审核通过了我就发你', '办妥了通知你', '老板签了我就发你',
    '签了再说', '通过了才能发', '下午签完了告诉你', '周五签完了给你', '传给你了吗我不记得',
    '合同签了再发你', '签了就寄给你'],
  还有下一步: ['已提交，等审核', '已提交审批，等结果', '发你了，但有问题要改', '已签，不过还有个疑问', '已审过，有问题', '已提交，待财务确认',
    'approved by legal, waiting for finance', 'Signed, waiting for the client'],
  转手: ['交给你了', '这事交给你了', '都交给你了，拜托', '剩下的交给你了', '后面就交给你了', '靠你了，交给你了',
    '交给我搞定', '我来搞定', '我去搞定', '我负责搞定', '想办法搞定', '尽力搞定', '保证搞定', '肯定搞定'],
  他人: ['老板发你了', '小王发你了', '财务已经发你了', '王总已签', '法务已审核', '小李签完了', '客户签好了'],
  english: ['Let me get this done', "I'll get it done tomorrow", 'Getting it done now', 'I want to get this done today',
    'need this done by Friday', 'Trying to get it finished', 'Get it done', 'I need it signed', 'Waiting to be approved',
    'To be delivered Friday', 'to be signed tomorrow', 'Tom sent it', 'Alice has already sent it', "I'd have sent it",
    'I sent you the wrong file', 'Sent to the wrong person', 'I sent the invoice to Alice instead'],
  其他: ['已确认延期', '已更新进度，继续做'],
  没把握: ['我以为发你了', '好像发你了', '似乎已经发你了', '感觉签完了', '我记得发你了', '可能已经发你了',
    '也许已经处理完了', '大约上午发你了', '说不定已经签了', '不确定是不是发你了', '已处理大半',
    'I thought I sent it', 'It seems to be sent', 'I believe it is done', 'Not sure, maybe sent it',
    'Looks like it is done', 'Sent from my iPhone'],
}

// 2.3 验收里必须关单的原话，防止护栏收得过紧。
const accepted = ['发你了', '刚发你了。', '蓝桥清单已发', '已经发给你了。', '发好了', '我刚刚发给你了', '签完了',
  '合同已签。', '办妥了', '已经发给您了。', '我完成了签字。', '确认单已签好。', '你要的文件已经发你了。', '已提交。',
  '已经签完合同。', 'The review is complete and signed.', '任务已完成。', '已完成100%', '我刚才亲自签完了。',
  '说明书发你了。', '快递已经寄给你了。', '我已经将文件发你了。', '发布计划已完成。', '计划书刚发给你了。',
  '我已完成准备工作。', 'Sent the plan.', 'I sent it after lunch.', 'Have sent the list.', '展厅色板已确认。',
  '处理完了。', '搞定', 'Done.', 'Sent.', 'I signed the contract.', 'Just sent it to you.',
  'It is now complete and submitted.',
  // 已过去的时间词配上办完的动作仍是办完。
  '今早发你了', '今天上午发你了', '上午发你了', '昨天发你了', '合同今天签了', '我下午已经发你了',
  // 「已」就在动作里，前面的时刻说的是过去。
  '报告下午已提交', '文件10点已发', '上午已处理', '合同今天已签', '今天已提交', '今早已处理完',
  // 随时找我、随时联系是客气话，不是报问题。
  '周报发你了，有问题随时找我。', '报告发你了，有问题随时联系。', '发你了，有疑问随时沟通',
  '合同已签，有问题联系法务', '已处理，有问题随时说', '发你了，有问题告诉我',
  'Done, waiting on your review']

describe('办完护栏', () => {
  for (const [group, texts] of Object.entries(refused)) {
    it('不把' + group + '当成办完', () => {
      assert.deepEqual(texts.filter(text => closes(text)), [])
    })
  }

  // 没把握和记错的说法里，有的已被别的护栏挡住，这里要求办完护栏自己也拦得住。
  it('办完护栏自己就拦下没把握的说法', () => {
    assert.deepEqual(refused['没把握']!.filter(text => completed(text)), [])
  })

  it('明确办完仍然关单', () => {
    assert.deepEqual(accepted.filter(text => !closes(text)), [])
  })
})
