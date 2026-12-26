import { z } from 'zod'
import type { Ref } from '../domain.ts'
import { requestOf, type IntakeMemoryContext, type ChatItem, type ChatLine, type ChatScope } from '../derive/chat-intake.ts'
import { CONCLUSION_MAX_CHARS } from '../contract/verdict.ts'
import { validateVerdict } from '../contract/verdict-validate.ts'
import type { Store } from '../storage/store.ts'
import type { Extraction } from './models.ts'

const finding = z.object({
  id: z.string().min(1),
  kind: z.enum(['task', 'commitment', 'decision', 'deadline', 'change', 'link', 'knowledge', 'brief']),
  summary: z.string().trim().min(1).max(400), quote: z.string().trim().min(1).max(240),
  related: z.string().min(1).nullable(),
}).strict()
const digest = z.object({ findings: z.array(finding).max(120) }).strict()
export type Finding = z.infer<typeof finding> & { id: Ref }
type Digest = z.infer<typeof digest>

/** A heading that runs long is cut to the limit. It must not cost the other findings of the window. */
function heading(summary: string): string {
  const letters = [...summary]
  return letters.length <= CONCLUSION_MAX_CHARS ? summary : letters.slice(0, CONCLUSION_MAX_CHARS - 1).join('').trimEnd() + '…'
}

export function validHeading(store: Store, event: Ref, summary: string, at: number) {
  return validateVerdict({ conclusion: summary, evidence: { events: [event], entities: [] } }, {
    now: new Date(at), allowedEvents: new Set([event]), entities: new Map(),
    allowedActionProtocols: store.context.packRegistry.mergedPolicyDefaults().allowedActionProtocols,
  }).ok
}

/** Only the authorized window and open items in this conversation can be cited. */
export function digestRequest(
  scope: ChatScope, kind: string, lines: Map<Ref, ChatLine>, open: ChatItem[],
  memory?: IntakeMemoryContext,
): Extraction<Digest> {
  const { evidence } = requestOf(scope, kind, [...lines.values()], [], open, lines, memory)
  return {
    purpose: 'digest', stage: 'digest', evidence, output: digest,
    tokens: Math.min(8192, 512 + lines.size * 100),
    instruction: 'Extract new facts in the original language. Skip small talk, duplicates, suggestions and resolved tasks. ' +
      'Report outstanding requests for the owner (task), promises involving the owner (commitment), decisions, deadlines, changes, ' +
      'links to earlier items, durable knowledge about a person or project, and at most one useful briefing line (brief). ' +
      'Use the exact message id and a verbatim supporting quote for each fact. Write a factual summary of up to 40 characters. ' +
      'Use related only for a link, giving the earlier message id or an open item anchor. Return empty findings when appropriate. Never draft replies.',
  }
}

export function grounded(
  output: Digest, lines: Map<Ref, ChatLine>, open: ChatItem[], authorized: (id: Ref, summary: string) => boolean,
  retained: (id: Ref) => boolean,
): Finding[] | undefined {
  const references = new Map([...lines.keys()].map((id, index) => [String(index), id]))
  open.forEach((item, i) => references.set('t' + i, item.anchor))
  const results: Finding[] = []
  const unique = new Set<string>()
  for (const fact of output.findings) {
    const id = references.get(fact.id)
    if (!id || fact.id.startsWith('t')) return
    if (!retained(id)) continue
    const related = fact.related === null ? null : references.get(fact.related)
    if (related === undefined) return
    if (fact.kind === 'link' && related && !retained(related)) continue
    const item = { ...fact, summary: heading(fact.summary), related }
    const line = lines.get(id)
    if (!line || !line.text.includes(item.quote) || !authorized(id, item.summary)) return
    if (item.kind === 'link') {
      if (!related || id === related) return
      const other = lines.get(related)
      if (!(other ? other.at <= line.at
        : open.some(task => task.anchor === item.related && task.data.pendingSince <= line.at))) return
    } else if (item.related !== null) return
    const key = item.kind === 'brief' ? item.kind : JSON.stringify([id, item.kind, item.related])
    if (unique.has(key)) return
    unique.add(key)
    results.push({ ...item, id })
  }
  return results
}
