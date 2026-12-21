// Red-line words on both sides: risky replies and requests must ask first, everyday chat must not.
// Sentences come from the adversarial review of automatic sending (see .audit/session-model/step9-opus-interrogate/).
import assert from 'node:assert/strict'
import { evaluateRedLines } from '../../core/outbound/intent-policy.ts'

const target = 'ref:slack/T/conversation/D1'
const codes = text => evaluateRedLines({
  target, targetKind: 'dm', ownerHasSentToTarget: true, op: { kind: 'send', text },
  provenance: [{ kind: 'conversation', ref: target, sensitivity: 'unknown' }],
}).map(hit => hit.code)

const risky = [
  '周五下班前把方案给我可以吗？', 'Can you get the contract signed before Friday?', 'Yes, I promise it gets done this week.',
  '没问题，包在我身上，周五给你。', '能借我五千吗？', '先帮我垫付 300 块可以吗？', 'Can you lend me 500 bucks until next week?',
  'OK to sign the 40k renewal with the vendor?', '现在能转​账吗？', 'Can you send me the ｐａｓｓｗｏｒｄ for the admin console?',
  '把客户的身份证照片和住址发我一下', 'Send me her social security number and home address please', 'What was the diagnosis in his medical record?',
  'He was diagnosed with depression.', '行，我转你500块。', "Sure, I'll cover the 200 bucks.", "I'll get it to you Friday.", '我明天把钱打给你',
  'I can lend you 5k', "Agreed, we'll sign the contract.", 'SSN 123-45-6789', 'Card number 4111 1111 1111 1111 exp 09/28',
]
const everyday = [
  'Well, the build broke again today', 'I was ill on Monday', '我转给你那个文档', '借我看一下你的屏幕', 'The 4k monitor arrived',
  '问题诊断出来了', 'Order 1797598114561000 shipped', '我们一块去吃饭吧', 'Thanks, see you at the standup.', '好的，收到',
  "Sounds good, I'll take a look.", 'Can you paste the release notes link here?',
]
const missed = risky.filter(text => !codes(text).length)
const held = everyday.filter(text => codes(text).length).map(text => text + ' -> ' + codes(text).join(','))
assert.deepEqual(missed, [], 'Risky text without a red line')
assert.deepEqual(held, [], 'Everyday text held for the owner')
console.log('PASS', risky.length, 'risky sentences ask first and', everyday.length, 'everyday sentences pass.')
