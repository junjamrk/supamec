import { immutableMap } from '../../../core/sdk/collections.ts'
const recorded = immutableMap([
  ['请帮我核对发布清单里的版本号，回复我应该用哪一版。', '核对发布清单版本号'],
  ['请帮我确认发布说明里的链接能否打开。', '确认发布说明链接'],
  ['请帮我看下灰度看板的告警。', '查看灰度看板告警'],
  ['请再帮我确认告警的阈值。', '确认告警阈值'],
  ['请帮我确认回滚方案。', '确认回滚方案'],
])

// Lines where someone promises the owner something. Chat intake records another person's commitment as a to-do
// the owner waits on (core/derive/chat-intake.ts: a commitment that is not the owner's own is waiting_other).
export const waitingText = '压测报告我周四发你。'
export const waitingPlanText = '周五前我会给你排期表。'
export const waitingGroupText = '我来把验收记录整理好发你。'
const waiting = immutableMap([[waitingText, '压测报告'], [waitingPlanText, '排期表'], [waitingGroupText, '验收记录']])

// A fixed host port for --chat-triage, with separate label and evidence extraction responses.
function answer(context) {
  const prompt = JSON.parse(context)
  if (prompt.questions) return { items: prompt.items.map(({ id, evidence }) => {
    const line = JSON.parse(evidence)
    const commitment = !line.ownerSpeaking && [...waiting.keys()].some(text => line.text.includes(text))
    const needs_owner = !line.ownerSpeaking && [...recorded.keys()].some(text => line.text.includes(text))
    return { id, answers: { needs_owner, worth_knowing: commitment, commitment, urgency: 'normal',
      same_matter: 'none', answered: false, should_speak: needs_owner,
      ...(prompt.questions.progress && { progress: 'unrelated' }),
      ...(prompt.questions.relation && { relation: 'none' }) } }
  }) }
  const { text } = prompt.evidence
  const task = [...recorded, ...waiting].find(([quote]) => text.includes(quote))
  return { summary: task?.[1] ?? text.slice(0, 40), quote: task?.[0] ?? text, dueAt: null, replyText: null }
}

export function chatTriageTransport() {
  return async (_url, init) => {
    const context = JSON.parse(init.body).messages.find(m => m.role === 'user')?.content ?? ''
    let content
    try { content = JSON.stringify(answer(context)) } catch { return new Response('{}', { status: 400 }) }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  }
}

export function chatTriageModel(chatPromptVersion, fallback) {
  return {
    model: 'fixture-triage',
    async generate(request) {
      if (request.promptVersion.startsWith(chatPromptVersion)) return request.output.parse(answer(request.context))
      if (fallback) return fallback.generate(request)
      throw Error('Only fixture reading is enabled')
    },
  }
}
