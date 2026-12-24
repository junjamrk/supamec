import { z } from 'zod'
import { applyAlertFrequency } from '../../proactivity/alert-feedback.ts'
import { OwnerRulesStore } from '../../policy/owner-rules.ts'
import { changeWatch, listWatches } from '../../reading/wake.ts'
import { pendingChiefQuestion } from '../../sessions/chief-messages.ts'
import { sessionId } from '../../sessions/model.ts'
import { sessionStreams } from '../../sessions/streams.ts'
import type { ChiefToolContext, McpShapeTool } from '../tools.ts'

const quote = z.string().trim().min(2).max(400)
  .describe('The owner’s own words from the message you are answering, copied exactly.')
const refused = { ok: false, error: '只有本人在主对话里亲口说的才算数。请引用本人这条消息的原话。' }

/**
 * These settings decide what may be sent in the owner's name, so text the agent merely read must not change them.
 * The host saved the question being answered before the agent saw it; the quote has to come from there.
 */
export function ownerSaid({ store, owner, sessionId: session }: ChiefToolContext, words: string): boolean {
  return !!session && !!pendingChiefQuestion(store.rawDb, owner, session)?.includes(words)
}

// Some providers accept only a plain object at the top of a tool's schema, so the fields an action needs are checked here.
const needs = (fields: Record<string, readonly string[]>) => (input: { action: string } & Record<string, unknown>, ctx: z.RefinementCtx) => {
  for (const field of fields[input.action] ?? []) {
    if (input[field] === undefined) ctx.addIssue({ code: 'custom', path: [field], message: `${input.action} needs ${field}` })
  }
}

const rulesSchema = z.object({
  action: z.enum(['list', 'add', 'remove']), quote: quote.optional(),
  rule: z.string().trim().min(2).max(400).optional().describe('For add: the rule as one readable sentence, in the owner’s language and without widening it.'),
  conversation: z.string().trim().min(1).optional().describe('For add: exact title of the one conversation it applies to. Omit for a rule that applies everywhere.'),
  ruleId: z.string().trim().min(1).optional().describe('For remove: the id from list.'),
}).strict().superRefine(needs({ add: ['quote', 'rule'], remove: ['quote', 'ruleId'] }))

const alertSchema = z.object({ frequency: z.enum(['less', 'more', 'default']), quote }).strict()

const watchSchema = z.object({
  action: z.enum(['list', 'add', 'remove']), quote: quote.optional(),
  name: z.string().trim().min(2).max(80).optional().describe('For add and remove: only the name to look for, a person, project or thing.'),
}).strict().superRefine(needs({ add: ['quote', 'name'], remove: ['quote', 'name'] }))

export function createOwnerChiefTools(): readonly McpShapeTool[] {
  const rules: McpShapeTool<z.infer<typeof rulesSchema>> = {
    name: 'owner_rules',
    description: 'The owner’s standing rules about what may be sent, what must be asked first and what matters, such as “发货进度可以直接回”. ' +
      'Add one when the owner states a rule, list them, or remove one. Rules are read whenever a message is judged and before anything is sent automatically. ' +
      'Money, commitments, sensitive content and first contact are always asked first; say so if a rule tries to waive that.',
    inputSchema: rulesSchema, readOnly: false, replay: 'unsafe',
    execute(input, ctx) {
      const store = new OwnerRulesStore(ctx.store.rawDb, { nowMs: () => ctx.clock.now().getTime() })
      if (input.action === 'list') return { rules: store.listRules(ctx.owner) }
      if (!ownerSaid(ctx, input.quote!)) return refused
      if (input.action === 'remove') {
        return store.removeRule(ctx.owner, input.ruleId!) ? { ok: true } : { ok: false, error: '没有这条规则。先列出规则再删除。' }
      }
      if (!input.conversation) return { ok: true, rule: store.addRule({ owner: ctx.owner, text: input.rule!, scope: 'global' }) }
      const rooms = sessionStreams(ctx.store, ctx.owner).filter(seed => seed.title === input.conversation)
      if (rooms.length !== 1) return { ok: false, error: rooms.length ? '有多个会话叫这个名字，请和本人确认是哪一个。' : '没有叫这个名字的会话，请核对名称。' }
      return { ok: true, rule: store.addRule({ owner: ctx.owner, text: input.rule!, scope: 'session', targetId: sessionId(rooms[0]!) }) }
    },
  }

  const alerts: McpShapeTool<z.infer<typeof alertSchema>> = {
    name: 'adjust_alerts',
    description: 'Interrupt the owner less, more, or as usual. Use it only when the owner’s message asks to change how often they are reminded or interrupted.',
    inputSchema: alertSchema, readOnly: false, replay: 'unsafe',
    execute({ frequency, quote: words }, ctx) {
      const gate = ctx.policyGate ?? ctx.store.context.services.policyGate
      if (!gate) return { ok: false, error: '提醒设置暂不可用' }
      if (!ownerSaid(ctx, words)) return refused
      return { ok: true, message: applyAlertFrequency(gate, ctx.owner, frequency) }
    },
  }

  const watch: McpShapeTool<z.infer<typeof watchSchema>> = {
    name: 'watch_name',
    description: 'Keep an eye on a name the owner asked you to watch: messages that mention it are read even in quiet groups. Add, remove or list.',
    inputSchema: watchSchema, readOnly: false, replay: 'unsafe',
    execute(input, ctx) {
      if (input.action === 'list') return { names: listWatches(ctx.store.rawDb, ctx.owner) }
      if (!ownerSaid(ctx, input.quote!)) return refused
      return changeWatch(ctx.store.rawDb, ctx.owner, input.action, input.name!)
    },
  }
  return [rules, alerts, watch] as readonly McpShapeTool[]
}
