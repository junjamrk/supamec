import type { Obligation } from '../domain.ts'
import type { RuleField, RuleFacts } from './predicate.ts'
import type { ItemState, RuleItem } from './ignore-rules.ts'

/** The ledger view of one item, as far as owner rules may see it. Counterparty and room refs stay opaque; names are labels only. */
export interface RuleSubject {
  id: string
  project: string
  state: Obligation['state']
  category: Obligation['category']
  conclusion: string
  systemOfRecord: string
  streams: readonly string[]
  history: Obligation['history']
  actionVersion?: string | undefined
  entityType?: string | undefined
  counterparty?: { ref: string, name: string } | undefined
  rooms?: Record<string, string> | undefined
  sourceTitle?: { zh: string, en: string } | undefined
}

const categoryNames: Record<string, string> = {
  approval: '审批', security: '安全', incident: '值班', build: '构建', mr: '合并请求', request: '请求', commitment: '承诺', waiting: '等待', life: '生活',
}

export function ruleFacts(item: Pick<RuleSubject, 'category' | 'conclusion' | 'systemOfRecord' | 'streams' | 'entityType' | 'counterparty'>): RuleFacts {
  return {
    category: item.category, title: item.conclusion, recognizer: item.systemOfRecord,
    ...(item.systemOfRecord === 'chat' ? { entityType: 'request' } : item.entityType ? { entityType: item.entityType } : {}),
    ...(item.counterparty && { counterparty: [item.counterparty.ref] }),
    ...(item.streams.length && { conversation: [...item.streams] }),
  }
}

export function ruleItem(item: RuleSubject): RuleItem {
  const last = item.history.at(-1)
  return {
    id: item.id, project: item.project, state: item.state as ItemState, at: last ? Date.parse(last.occurredAt) : 0,
    version: item.actionVersion ?? JSON.stringify([item.state, item.history.length, last?.occurredAt ?? null]),
    title: item.conclusion, facts: ruleFacts(item),
  }
}

/** Known items the owner cannot view right now. They only join the activation baseline and never appear in a dry run. */
export function baselineOnly(id: string, project: string): RuleItem {
  return { id, project, state: 'done', at: 0, version: 'baseline', title: '', facts: {} }
}

/** Readable values for rule descriptions, collected from the items the owner can see. */
export class RuleLabels {
  private readonly uiLabels: Readonly<Record<string, string>>
  constructor(uiLabels: Readonly<Record<string, string>> = {}) { this.uiLabels = uiLabels }
  private names = new Map<string, string>()
  add(item: RuleSubject) {
    if (item.counterparty?.name) this.names.set('counterparty\u0000' + item.counterparty.ref, item.counterparty.name)
    for (const [ref, name] of Object.entries(item.rooms ?? {})) if (name) this.names.set('conversation\u0000' + ref, name)
    const source = item.systemOfRecord === 'chat' ? '会话' : item.sourceTitle?.zh
    if (source) this.names.set('recognizer\u0000' + item.systemOfRecord, source)
    if (item.entityType && item.sourceTitle?.zh) this.names.set('entityType\u0000' + item.entityType, item.sourceTitle.zh)
    if (item.systemOfRecord === 'chat') this.names.set('entityType\u0000request', '会话请求')
  }
  label = (field: RuleField, value: string): string => {
    if (field === 'category') return this.uiLabels['category.' + value] ?? categoryNames[value] ?? value
    if (field === 'title') return value
    return this.names.get(field + '\u0000' + value) ?? (field === 'counterparty' || field === 'conversation' ? '未命名' : value)
  }
}
