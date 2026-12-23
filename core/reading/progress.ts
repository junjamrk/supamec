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

/** 消息里是否出现了能指向这件事的词。也用来排候选事项的先后。 */
export function namesSubject(text: string, conclusion: string) {
  const stripped = text.toLowerCase().replace(/已经|发给?你了?|我会|今天|明天|后天|刚刚|完成|处理|给你|请你|收到|下午|上午|晚上/gu, ' ')
  const label = conclusion.toLowerCase()
  return [...stripped.matchAll(/[\p{Script=Han}]{2,}|[a-z0-9][-a-z0-9]{2,}/gu)].some(([word]) => {
    if (!/\p{Script=Han}/u.test(word)) return label.includes(word)
    for (let j=1; j<word.length; j++) if (label.includes(word.slice(j-1,j+1))) return true
    return false
  })
}

// 多个候选不能按最近一个猜。引用可指向具体原文，否则只认能区分事项的文字。
function namesOnly(line: ChatLine, target: ChatItem, choices: ChatItem[]) {
  if (line.replyTo) return line.replyTo === target.anchor
  if (choices.length === 1) return true
  const matched = choices.filter(i => namesSubject(line.text, i.data.conclusion))
  return matched.length === 1 && matched[0] === target
}

// “发起”“审核中”只说明流程开始。泛指动作（如“完成”）还要有完成时态。
const delivery = /(?:发|交|传|寄|给)(?:送|付|给|到)?(?:你|您|大家|邮箱|群里)?(?:了|完|好|过去了)(?!解)/u
// 将来的时间点出现在动作前后，说的都是打算，不是已经办完。
const future = /今晚|明天|明早|明晚|后天|下周|本周|这周|周[一二三四五六日天]|星期[一二三四五六日天]|月底|月末|晚点|晚些|回头|改天|到时候|过[两几]天|下班前|分钟后|小时后|[0-9一二两三四五六七八九十]+\s*天/u
// 「今天」「下午」「十点」这类时刻本身不分过去将来：动作带「了」或句里有「已/刚」才是办完。
const timeOfDay = /今天|今日|今早|今晨|上午|中午|下午|晚上|[0-9一二两三四五六七八九十]{1,3}\s*点/u
const byOther = /(?:老板|领导|同事|客户|财务|法务|人事|行政|供应商|对方|小[\p{Script=Han}]|[\p{Script=Han}]{1,2}(?:总|经理|主管))(?:们)?(?:刚刚?|已经?|早就?|之前)?$/u
const finished = /已(?:经)?(?:发(?!起)|交|传|寄|提交|审|签|确认|合并|上线|处理|解决|更新|修复|安排|关闭|备案|办|回复|预订|完成)|(?:刚刚?|已经?)(?:处理完|签完|签好|完成)|完成了|搞定|办妥|办结|交付完毕|处理完|解决了|修好|签好了?|签完了?|签了|通过了|^完成[。!.]*$/u
const reported = /\b(?:done|sent|delivered|uploaded|completed|finished|fixed|resolved|approved|submitted|signed|shipped)\b/iu

// 即使模型标成办完，进度、预计时间和转述也不能解除后件的等待。
export function completed(raw: string) {
  const text = raw.normalize('NFKC')
  const action = delivery.exec(text) ?? finished.exec(text) ?? reported.exec(text)
  if (!action) return false
  // 「我已完成准备工作」「说明书发你了」中的名词不表示将来或转述。
  const before = text.slice(0, action.index).trim()
  const after = text.slice(action.index + action[0].length)
  if (/正在|本来|帮我|请(?:你|您|在|帮|于|把)|麻烦|还需|需要|无法|(?:今晚|下周)$/u.test(before)) return false
  if (/[不别勿]|无需|取消|懒得|要$|尽力|保证|肯定|包在|负责|想办法|设法|我来|我去|我们来|交给我/u.test(before)) return false
  if (/(?:快(?:要|能)?$|正要|就要|即将|马上|差点|差一步|几乎|就差|预计|估计|应该|大概|看起来|打算|争取|希望|尽量|尽快|准备|我(?:们)?会|有望|有待|稍后|一会|明天|后天|等下)/u.test(before)) return false
  if (future.test(after) || (future.test(before) && !/[已刚]/u.test(before))) return false
  if (timeOfDay.test(before) && !/了/u.test(action[0]) && !/[已刚]/u.test(before + action[0])) return false
  // 「我以为发你了」「好像发你了」是没把握或记错，不能凭它关单。
  if (/以为|好像|似乎|感觉|记得|可能|也许|大约|说不定|没准|不确定/u.test(before) ||
    /\b(?:maybe|seem(?:s|ed)?|thought|not sure|unsure|looks? like|looked like)\b/iu.test(before)) return false
  // 「Sent from my iPhone」是签名，不是办完的回话。
  if (/\bfrom my (?:iphone|ipad|phone|android|mobile|device)\b/iu.test(text)) return false
  if (/(?:计划|将)(?:在|于|今天|本|下|这|会|要|能|尽|晚上|下午|上午|周|$)/u.test(before) && !/^(?:已|刚)/u.test(action[0])) return false
  if (/(?:等|先|待|一旦)[^,。!?]{0,24}$/u.test(before) || /(?:完成|办好|签完|发给你|确认)(?:后|再|才|就|会|时)|[么吧嘛呢][。!,.\s]*$/u.test(text)) return false
  // 「合同签了再发你」：办完的是前一步，东西要等那一步才交到本人手上。
  if (/[了完好]\s*(?:再|就|才)[^,。!?]{0,8}(?:发|交|给|寄|传|报|送|提交)/u.test(text)) return false
  // 「有问题告诉我」里的告诉说的是问题，不是这件事还差一步，先把这半句摘掉再看。
  const pending = after.replace(/(?:还)?有(?:些|个|点|几个)?(?:问题|疑问|异议)[^。!?]*/u, '')
  if (/告诉|通知|叫我|喊我|发我|给我|再说|才能|我就|就[发给]|继续/u.test(pending)) return false
  if (/说(?!明)|表示|转告|通知我|据称/u.test(before) || byOther.test(before) ||
    /^(?:他|她|对方|同事)(?:们)?(?:刚|已|早|之前|发|传|交|签|完|处理)/u.test(text)) return false
  if (/^(?!(?:Have|Has|Had|Just|The|We|It|Sent|Done)\b)[A-Z][a-z]+(?:\s+(?:has|have|had|already|just))*\s*$/u.test(before)) return false
  if (/\b(?:almost|nearly|please|needs? to|plan(?:ning)? to|think|guess|believe|probably|possibly|apparently|expected|should|could|can|once|after|when|until|about to|going to|said|says|reported|let me|i'?[ld]|get(?:ting)? (?:it|this)|to be|waiting|trying|want|need)\b|^(?:is|are|do|does|did|has|have|was|were)\s+\S|^(?:he|she|they)\b/iu.test(before)) return false
  if ([...text.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)].some(match => Number(match[1]) !== 100)) return false
  // 「已提交，等审核」「waiting for finance」：这一步办完了，事情还卡在下一步。
  if (/失败|发错|撤回|等待|[等待](?:审|批|确认|回复|结果|反馈|通知|消息|财务|法务|领导|老板)|延期|顺延|(?:审核|处理|进行|签署)中|不了|\bwaiting\b(?!\s+(?:on|for)\s+(?:you|your)\b)|\b(?:failed|failure|pending|wrong|instead|\w+n['’]t)\b/iu.test(text)) return false
  // 「已审过，有问题」：报了问题就还没了结。
  // 「有问题随时找我」是客气话，报问题的才是没了结。
  if (/[，,、。;；\s](?:但是?|不过|可是|只是)?(?:还)?有(?:些|个|点|几个)?(?:问题|疑问|异议)(?!\s*(?:随时|随後|再|就|请|可以|尽管|找|联系|联络|叫|说|问|告诉|反馈|沟通|call))/u.test(text)) return false
  // 「交给你了」是转手，「发给法务」是给了别人，都不是把东西交到本人手上。
  if (/交给[你您]了|吗|(?:发给|回复|提交|寄给|交给|抄送)(?:老板|领导|同事|客户|财务|法务|人事|行政|供应商|小[\p{Script=Han}])/u.test(text)) return false
  return !/没|并非|不[是会能打]|未|还差|还在|还剩|还有|一半|大半|多半|大部分|部分|差不多|发给?[他她它]|\b(?:not|never|will|later|haven't|didn't|partially)\b/iu.test(text)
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
