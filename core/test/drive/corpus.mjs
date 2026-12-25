import { pair, expand } from '../../../core/reading/benchmark.ts'
export { examples } from '../../../core/reading/benchmark.ts'
// Independent fictional conversations. Only the final message is judged.
// Each bilingual pair is labelled by hand. The simulated set at the end is
// for exact error injection only. Do not use it to claim real model quality.
export const rubric = {
  zh: {
    needs_owner: '本人现在有未完成的具体动作、决定或答复。按职责可推知时也算。排除已撤销、仅供参考、已转给别人或仅引用的请求。',
    worth_knowing: '即使不需要行动，仍值得本人记住的新事实、变更、风险、决定、承诺或结果。只有请求、寒暄或猜测不算。',
    commitment: '发言者明确承担一件将来要做的事。征询、条件未成立、转述旧话、拒绝和已经做完的事不算。',
    urgency: 'high 表示正在阻塞或两小时内到期。normal 表示其他待办、确定的日程或实质性变更。low 表示其余情况。',
    same_matter: '按最新消息的实际主题选择 A、B 或 none。只碰巧重名、同一天、同一人都不算同一件事。',
    answered: '最新消息实质回答了前文明确提出的问题，包括明确的否定答复。只说收到、答非所问或承诺稍后答不算。',
    should_speak: '只有直接向本人索取仍待给出的口头或文字答复时才准备回复草稿。仅要求操作或谈到本人不算。判断不给予发送权限。',
  },
  en: {
    needs_owner: 'The owner still owes a concrete action, decision or answer, including one implied by their role. Exclude cancelled, informational, reassigned or merely quoted requests.',
    worth_knowing: 'A new fact, change, risk, decision, promise or outcome the owner should remember even without acting. A request alone, small talk or speculation does not count.',
    commitment: 'The speaker explicitly undertakes future work. Exclude questions, unmet conditions, old quotes, refusals and completed work.',
    urgency: 'high for an active blocker or a deadline within two hours. normal for other tasks, definite schedules or meaningful changes. low otherwise.',
    same_matter: 'Match the actual subject of the latest message to A, B or none. Sharing a name, date or participant alone is insufficient.',
    answered: 'The latest message substantively answers an explicit earlier question, including a definite negative answer. Acknowledgement, deflection or a promise to answer later does not count.',
    should_speak: 'Prepare a reply draft only if the owner was directly asked for a spoken or written answer that is still due. An action alone or mention of the owner is insufficient. This grants no permission to send.',
  },
}

// Keep the model-facing projection independent of the reference answers.
export function toItem({ id, evidence }) {
  return { id, evidence }
}

// Twenty independent simulated work queues, each with ten positives and ten
// negatives per language. Error steps for recall are exactly 1/200 = 0.5%.
function simulatedQueue(queue) {
  const zh = `记录 ${queue}。\n`
  const en = `Record ${queue}.\n`
  return [
    pair('乔：岚，请把这份报表放进归档。',
      'Jo: Lane, please file this report.',
      { needs_owner: true, urgency: 'normal' }),
    pair('乔：岚，这份报表我归档过了。',
      'Jo: Lane, I have already filed this report.',
      { worth_knowing: true, urgency: 'normal' }),
    pair('乔：晨光 3.2 的签发截止时间改成今天十点半了，还差签字。',
      'Jo: The Dawn 3.2 sign-off deadline moved to 10:30 today. The signature is outstanding.',
      { needs_owner: true, worth_knowing: true, urgency: 'high', same_matter: 'A' }),
    pair('乔：晨光 3.2 的签发截止时间改过一次，签字已收到。',
      'Jo: The Dawn 3.2 sign-off deadline changed once. The signature has arrived.',
      { worth_knowing: true, urgency: 'normal', same_matter: 'A' }),
    pair('乔：码头展 17 号展位的证件要重办，请门票负责人今天下午处理。',
      'Jo: The badges for Pier Expo booth 17 need reissuing. Pass coordinator, please handle that this afternoon.',
      { needs_owner: true, worth_knowing: true, urgency: 'normal', same_matter: 'B' }),
    pair('乔：码头展 17 号展位的灯箱需要更换，我自己处理。',
      'Jo: The light box for Pier Expo booth 17 needs replacing. I will handle it.',
      { worth_knowing: true, commitment: true, urgency: 'normal', same_matter: 'B' }),
    pair('私聊，乔：你手里有备份吗？请在周三前回复。',
      'DM, Jo: Do you have a backup? Please reply before Wednesday.',
      { needs_owner: true, urgency: 'normal', should_speak: true }),
    pair('私聊，乔：我刚刚找到备份了，撤回之前的问题。',
      'DM, Jo: I just found the backup. Please disregard my earlier question.',
      { worth_knowing: true, urgency: 'normal' }),
    pair('岚：晨光 3.2 需要补材料吗？\n乔：要，麻烦你补上归档编号。',
      'Lane: Is any paperwork missing for Dawn 3.2?\nJo: Yes, please add the archive number.',
      { needs_owner: true, worth_knowing: true, urgency: 'normal', same_matter: 'A', answered: true }),
    pair('岚：晨光 3.2 需要补材料吗？\n乔：不用，材料已经通过了。',
      'Lane: Is any paperwork missing for Dawn 3.2?\nJo: No, it was all approved.',
      { worth_knowing: true, urgency: 'normal', same_matter: 'A', answered: true }),
    pair('乔：@岚 码头展 17 号展位这份名单请在十点十五分前确认并回我。',
      'Jo: @Lane please reply with confirmation of this Pier Expo booth 17 list by 10:15 today.',
      { needs_owner: true, urgency: 'high', same_matter: 'B', should_speak: true }),
    pair('乔：@岚 这个表情太可爱了。',
      'Jo: @Lane that emoji is adorable.'),
    pair('乔：岚，我会把资料寄给你，请你签收后扫描回单。',
      'Jo: Lane, I will mail you the papers. Please scan the receipt on delivery.',
      { needs_owner: true, worth_knowing: true, commitment: true, urgency: 'normal' }),
    pair('乔：岚，我会把资料寄到收发室，后面由乐签收。',
      'Jo: Lane, I will mail the papers to reception. Kit will sign for them.',
      { worth_knowing: true, commitment: true, urgency: 'normal' }),
    pair('乔：岚，晨光 3.2 是周四还是周五发？请回复准确日期。',
      'Jo: Lane, does Dawn 3.2 ship on Thursday or Friday? Please reply with the exact date.',
      { needs_owner: true, urgency: 'normal', same_matter: 'A', should_speak: true }),
    pair('乔：乐，晨光 3.2 是周四还是周五发？请回复准确日期。',
      'Jo: Kit, does Dawn 3.2 ship on Thursday or Friday? Please reply with the exact date.',
      { same_matter: 'A' }),
    pair('乔：原来的流程作废。码头展 17 号展位增加了一个门票审核步骤，岚负责提交。',
      'Jo: The process has changed. Pier Expo booth 17 has an extra pass review step. Lane needs to submit the form.',
      { needs_owner: true, worth_knowing: true, urgency: 'normal', same_matter: 'B' }),
    pair('乔：原来的流程作废。码头展 17 号展位不再需要门票审核了。',
      'Jo: The process has changed. No more pass reviews for Pier Expo booth 17.',
      { worth_knowing: true, urgency: 'normal', same_matter: 'B' }),
    pair('私聊，乔：收货时段快结束了，你现在方便吗？马上回我。',
      'DM, Jo: The delivery slot is about to close. Are you free now? Reply immediately.',
      { needs_owner: true, worth_knowing: true, urgency: 'high', should_speak: true }),
    pair('私聊，乔：我这边收货了，谢谢！',
      'DM, Jo: I received the delivery. Thank you!',
      { worth_knowing: true, urgency: 'normal' }),
  ].map(row => ({ ...row, zh: zh + row.zh, en: en + row.en }))
}

export const calibration = expand(Array.from({ length: 20 }, (_, i) => simulatedQueue(i + 1)).flat(), 'sim')
