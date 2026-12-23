import type { ChatItem, ChatLine, ChatVerdict } from '../derive/chat-intake.ts'
import type { Answer, Question } from './decision.ts'
import type { Candidates } from './work.ts'

export const progressQuestion: Question = {
  type: 'choice',
  instructions: 'For the one open task selected by same_matter, classify only this speaker’s actual update. Treat quoted requests, negation, questions, uncertainty, a different subject, or ambiguous matches as unrelated. A plain “发你了” can complete a single pending delivery.',
  criteria: {
    done: 'The responsible speaker reports that they actually finished this task. A plan, conditional, near completion, question or third-party report is never completion.',
    progress: 'They reported concrete progress but the task remains open.',
    rescheduled: 'They gave a new definite deadline.',
    unrelated: 'No clear update for exactly one open task.',
  },
}

// 多个候选不能按最近一个猜。引用可指向具体原文，否则只认能区分事项的文字。
function namesOnly(line: ChatLine, target: ChatItem, choices: ChatItem[]) {
  if (line.replyTo) return line.replyTo === target.anchor
  if (choices.length === 1) return true
  const text = line.text.toLowerCase().replace(/已经|发给?你了?|我会|今天|明天|后天|刚刚|完成|处理|给你|请你|收到|下午|上午|晚上/gu, ' ')
  const matched = choices.filter(i => {
    const label = i.data.conclusion.toLowerCase()
    return [...text.matchAll(/[\p{Script=Han}]{2,}|[a-z0-9][-a-z0-9]{2,}/gu)].some(([word]) => {
      if (!/\p{Script=Han}/u.test(word)) return label.includes(word)
      for (let j=1; j<word.length; j++) if (label.includes(word.slice(j-1,j+1))) return true
      return false
    })
  })
  return matched.length === 1 && matched[0] === target
}

// “发起”“审核中”只说明流程开始。泛指动作（如“完成”）还要有完成时态。
const delivery = /(?:发|交|传|寄|给)(?:送|付|给|到)?(?:你|您|大家|邮箱|群里)?(?:了|完|好|过去了)/u
const finished = /已(?:经)?(?:发(?!起)|交|传|寄|提交|审|签|确认|合并|上线|处理|解决|更新|修复|安排|关闭|备案|办|回复|预订|完成)|(?:刚刚?|已经?)(?:处理完|签完|签好|完成)|完成了|搞定|办妥|办结|交付完毕|处理完|解决了|修好|签好了?|签完了?|签了|通过了|^完成[。!.]*$/u
const reported = /\b(?:done|sent|delivered|uploaded|completed|finished|fixed|resolved|approved|submitted|signed|shipped)\b/iu

// 即使模型标成办完，进度、预计时间和转述也不能解除后件的等待。
function completed(raw: string) {
  const text = raw.normalize('NFKC')
  const action = delivery.exec(text) ?? finished.exec(text) ?? reported.exec(text)
  if (!action) return false
  // 「我已完成准备工作」「说明书发你了」中的名词不表示将来或转述。
  const before = text.slice(0, action.index).trim()
  if (/正在|本来|帮我|请(?:你|您|在|帮|于|把)|麻烦|还需|需要|无法|(?:今晚|下周)$/u.test(before)) return false
  if (/(?:快(?:要|能)?$|正要|就要|即将|马上|差点|差一步|几乎|就差|预计|估计|应该|大概|看起来|打算|争取|希望|尽量|尽快|准备|我(?:们)?会|有望|有待|稍后|一会|明天|后天|等下)/u.test(before)) return false
  if (/(?:计划|将)(?:在|于|今天|本|下|这|会|要|能|尽|晚上|下午|上午|周|$)/u.test(before) && !/^(?:已|刚)/u.test(action[0])) return false
  if (/(?:等|先|待|一旦)[^,。!?]{0,24}$/u.test(before) || /(?:完成|办好|签完|发给你|确认)(?:后|再|才|就|会|时)|[么吧嘛呢][。!,.\s]*$/u.test(text)) return false
  if (/说(?!明)|表示|转告|通知我|据称/u.test(before) || /^(?:他|她|对方|同事)(?:们)?(?:刚|已|早|之前|发|传|交|签|完|处理)/u.test(text)) return false
  if (/\b(?:almost|nearly|please|needs? to|plan(?:ning)? to|think|guess|believe|probably|possibly|apparently|expected|should|could|can|once|after|when|until|about to|going to|said|says|reported)\b|^(?:is|are|do|does|did|has|have|was|were)\s+\S|^(?:he|she|they)\b/iu.test(before)) return false
  if ([...text.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)].some(match => Number(match[1]) !== 100)) return false
  if (/失败|发错|撤回|等待|(?:审核|处理|进行|签署)中|不了|\b(?:failed|failure|pending|\w+n['’]t)\b/iu.test(text)) return false
  return !/没|并非|不[是会能打]|未|还差|还在|还剩|还有|一半|部分|差不多|发给?[他她它]|\b(?:not|never|will|later|haven't|didn't|partially)\b/iu.test(text)
}

export function progressAction(line: ChatLine, answer: Answer | undefined, ref: Candidates[number] | undefined,
  open: ChatItem[]): ChatVerdict | undefined {
  if (answer?.type !== 'choice' || !ref?.item || line.authorKind && line.authorKind !== 'human' || line.isCardFallback) return
  const kind = answer.choice
  if (kind !== 'done' && kind !== 'progress' && kind !== 'rescheduled') return
  const choices = open.filter(i => i.data.state !== 'done' && i.data.category !== 'life' && i.data.pendingSince < line.at &&
    (line.own ? i.data.direction === 'owe_other' : i.peer === line.author &&
      (i.data.direction === 'owed_by_other' || (kind === 'rescheduled' && i.data.category === 'request' && i.data.dueAt))))
  const target = choices.find(i => i.data.id === ref.item && i.anchor === ref.event)
  const text = line.text.trim()
  if (!target || !text || text.length > 240 || !namesOnly(line,target,choices)) return
  if (/[?？“”「」"‘’]|^>|(?:也许|可能|如果|好像|是否|转述|据说|吗[。！]?\s*$)|\b(?:maybe|if|might|would)\b/iu.test(text)) return
  if (kind === 'done' && !completed(text)) return
  return {
    kind: kind === 'done' ? 'resolution' : !line.own && target.data.direction === 'owe_other' ? 'request' : 'commitment',
    progress:kind, anchor:line.id,
    counterparty:target.peer, refersTo:target.data.id, quote:text, summary:text.slice(0,80),
    dueAt:null, confidence:'high', urgency:target.urgency,
  }
}
