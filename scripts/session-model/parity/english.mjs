// The demo's English content. The product shows Core's text as sent and never translates it; an English demo
// therefore needs English data. Strings come from the prototype's English (prototype/sessions.js SESSIONS) and the
// demo entries of the dictionary the client used to apply (removed from public/i18n.js tx()).
import { immutableMap } from '../../../core/sdk/collections.ts'
const EXACT = immutableMap([
  ['问了你两件事 · 回复已拟好', 'Asked you two things · reply drafted'], ['发布负责人', 'Release owner'],
  ['等你看灰度发布单 · 49 小时', 'Waiting on the rollout sheet · 49 h'], ['测试负责人', 'QA lead'],
  ['分身已回复 · 0:42 内可撤回', 'Twin replied · undo within 0:42'], ['运营', 'Operations'],
  ['昨天 · 没有待办', 'Yesterday · nothing open'], ['外部顾问', 'Outside consultant'],
  ['你承诺周四给灰度结论', 'You promised a rollout call by Thursday'], ['已连接 · @you', 'Connected · @you'],
  ['3 个评审等你 · 1 个 CI 失败', '3 reviews waiting · 1 CI failing'], ['第三方场景包', 'Third-party pack'],
  ['建议一笔模拟单 · 等你批准', 'Proposes a paper order · awaiting approval'],
  ['MR!17 超时重试预审与单测', 'MR!17 retry limit review & race test'], ['小林合并请求预核与起草', 'Verify & draft combined reply for Lin'],
  ['排查 SwiftUI Canvas 缩放抖动', 'Debug SwiftUI Canvas zoom jitter'], ['飞书审批', 'Lark Approvals'], ['飞书', 'Feishu'],
])
// Proper names, replaced inside longer strings too. Longest first, so the group's name wins over the project's.
const NAMES = [
  ['发布 A 工作群', 'Release A group'], ['发布 A', 'Release A'], ['研发项目', 'Core Repo'], ['模拟交易', 'Paper trading'],
  ['小林', 'Xiao Lin'], ['小周', 'Xiao Zhou'], ['陈默', 'Chen Mo'], ['赵宁', 'Zhao Ning'],
]

function translate(value) {
  if (typeof value === 'string') {
    if (EXACT.has(value)) return EXACT.get(value)
    return NAMES.reduce((text, [zh, en]) => text.replaceAll(zh, en), value)
  }
  if (Array.isArray(value)) return value.map(translate)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, translate(item)]))
  return value
}

/** Every string Core would have sent in an English-speaking owner's demo. Keys are untouched. */
export function english(r) {
  for (const key of Object.keys(r)) r[key] = translate(r[key])
}
