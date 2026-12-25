// The same five arrivals are replayed against the saved tree and the new one.
// Each time shift changes only the demo process's clock.
export const startAt = Date.parse('2026-12-10T06:00:00+08:00')
export const oversized = 'Weather forecast for the weekend. '.repeat(450).trim()
export const signature = '远航发布单现在只差你签字，今天中午前要交。'
export const moved = '远航发布改到周五，其他安排不变。'
export const direct = '请帮我确认发布说明里的链接能否打开。'
export const link = '远航发布对应的工单是 ORB-427，验收仍等签字。'
export const addressed = '<@UDEMO> 请帮我确认回滚方案。'
const decisions = Object.freeze({
  [signature]: Object.freeze({ task: '签署远航发布单', important: true, matter: '远航发布', urgency: 'high' }),
  [moved]: Object.freeze({ important: true, matter: '远航发布', change: '远航发布改到周五' }),
  [link]: Object.freeze({ important: true, matter: '远航发布', change: '远航发布关联 ORB-427' }),
  [direct]: Object.freeze({ task: '确认发布说明链接', addressed: true }),
  [addressed]: Object.freeze({ task: '确认回滚方案', addressed: true }),
})
export function decisionFor(text) {
  return Object.hasOwn(decisions, text) ? decisions[text] : undefined
}
const conversation = Array.from({length: 100}, (_, i) => ({
  room: 'group',
  text: i === 7 ? signature : i === 44 ? moved : i === 86 ? link
    : (i % 2 === 0 ? '午休散步，分享一张路边的照片。' : 'Another coffee photo from the walk. ') + (i + 1),
}))
export const day = [
  { hours: 2, rows: conversation.slice(0, 25) },
  { hours: 3, rows: [...conversation.slice(25, 50), { room: 'dm', text: direct }] },
  { hours: 3, rows: conversation.slice(50, 75) },
  { hours: 3, rows: [...conversation.slice(75), { room: 'group', text: addressed }] },
  { hours: 4, rows: [] },
]

export const tokens = text => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)
export function counter() {
  const attempts = []
  const estimated = (stage, promptVersion, input, output, items) => {
    attempts.push({ stage, promptVersion, input: tokens(input), output: tokens(output), items, measured: false })
  }
  const model = {
    model: 'recorded-judge',
    async generate(request) {
      const { promptVersion, instructions, context } = request
      const payload = JSON.parse(context)
      let result, stage = 'judge'
      if (payload.new) {
        result = { items: payload.new.flatMap(row => {
          const item = decisionFor(row.text) ?? (row.text.endsWith(addressed.slice(9)) ? decisionFor(addressed) : undefined)
          if (!item?.task) return []
          return [{ kind: 'request', anchor: row.id, refersTo: null, summary: item.task, quote: row.text,
            counterparty: row.author, dueAt: null, confidence: 'high', urgency: 'soon', reason: 'request' }]
        }) }
      } else if (payload.messages && promptVersion.startsWith('session-card')) {
        stage = 'deep'
        const row = payload.messages[0]
        result = { items: [], ambient: { engage: true, attention: 'needs', reason: 'direct request',
          triggerEventId: row.eventId, sorEvidenceRefs: [row.eventId], replyText: '我先核对一下记录。' } }
      } else if (request.schemaName === 'DisentangleDlaSc') {
        result = { assignments: payload.ambiguousMessages.map(({ eventId }) => ({ eventId, targetThreadRef: 'NEW' })) }
      } else if (request.schemaName === 'SituationMergeJudge') {
        result = { selectedSituationId: 'NONE', confidence: 1, rationale: 'distinct topics' }
      } else if (request.schemaName === 'ArtifactLinkJudge') {
        result = { selectedArtifactKey: 'NONE', confidence: 1, rationale: 'no matching reference' }
      } else {
        estimated(stage, promptVersion, instructions + context, '', 0)
        throw Error('No recorded response for ' + promptVersion)
      }
      estimated(stage, promptVersion, instructions + context, JSON.stringify(result), (payload.new ?? payload.messages ?? payload.ambiguousMessages ?? []).length)
      return request.output.parse(result)
    },
  }
  const chief = base => ({ ...base, async turn(input) {
    const result = await base.turn(input)
    estimated('chief', 'chat', JSON.stringify(input.messages), JSON.stringify(result), 1)
    return result
  } })
  return { attempts, model, chief }
}

export function summarize(attempts) {
  const result = {}
  for (const stage of ['judge', 'digest', 'deep', 'history', 'chief', 'total']) {
    const selected = attempts.filter(call => stage === 'total' || call.stage === stage)
    const sum = key => selected.reduce((n, call) => n + (call[key] ?? 0), 0)
    result[stage] = { calls: selected.length, input: sum('input'), output: sum('output'),
      tokens: sum('input') + sum('output'), items: sum('items') }
  }
  return result
}

// Structured extracts are returned only for the recorded source messages.
export function extract(body) {
  const prompt = body.messages?.at(-1)?.content
  if (!prompt?.startsWith('{')) return
  const { evidence } = JSON.parse(prompt)
  if (['daily_checkin', 'briefing', 'look_around'].includes(evidence?.task)) return { message: null }
  const factOf = text => decisionFor(text) ?? (text.endsWith(addressed.slice(9)) ? decisionFor(addressed) : undefined)
  if (evidence?.messages) {
    const findings = []
    for (const { id, text } of evidence.messages) {
      const fact = factOf(text)
      if (!fact) continue
      const add = (kind, summary) => findings.push({ id, kind, summary, quote: text, related: null })
      if (fact.change) {
        add('change', fact.change)
        if (text === moved) add('brief', fact.change)
        if (text === link) add('knowledge', fact.change)
      }
      if (text === signature) add('deadline', '远航发布单今天中午前要交')
    }
    return { findings }
  }
  if (evidence?.text) {
    const fact = factOf(evidence.text)
    if (!fact) return
    return {
      summary: fact.task ?? fact.change, quote: evidence.text, dueAt: null,
      replyText: fact.addressed && body.messages[0].content.includes('propose') ? '我先核对一下记录。' : null,
    }
  }
}
