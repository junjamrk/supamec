import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { CorrectionError } from '../knowledge/correction.ts'

export const ruleFields = [
  'category',
  'counterparty',
  'conversation',
  'recognizer',
  'entityType',
  'title',
] as const

export type RuleField = (typeof ruleFields)[number]

export type Leaf =
  | { field: RuleField; op: 'eq' | 'contains'; value: string; scope?: 'any' | 'all' }
  | { field: RuleField; op: 'in'; value: string[]; scope?: 'any' | 'all' }

export type Predicate = Leaf | { all: Predicate[] } | { any: Predicate[] } | { not: Predicate }

export type RuleFacts = Partial<Record<RuleField, string | readonly string[]>>

type MultiValuedField = 'counterparty' | 'conversation'
type RuleScope = 'any' | 'all'

const MAX_DEPTH = 5
const MAX_NODES = 16
const MAX_CHILDREN = 8
const MAX_IN_VALUES = 10
const MAX_VALUE_LENGTH = 128
const MAX_DESCRIPTION_LENGTH = 200

const ruleFieldSet: ReadonlySet<string> = immutableSet<string>(ruleFields)

const fieldLabels: Record<RuleField, string> = {
  category: '类别',
  counterparty: '对方',
  conversation: '会话',
  recognizer: '来源',
  entityType: '业务类型',
  title: '标题',
}

const operatorLabels = {
  eq: '是',
  contains: '包含',
  in: '是以下之一',
} as const

function invalidCondition(): never {
  throw new CorrectionError(400, 'Invalid rule condition')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)) {
      return false
    }
  }
  return true
}

function isRuleField(value: unknown): value is RuleField {
  return typeof value === 'string' && ruleFieldSet.has(value)
}

function isMultiValuedField(field: RuleField): field is MultiValuedField {
  return field === 'counterparty' || field === 'conversation'
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function parseTrimmedValue(raw: unknown): string {
  if (typeof raw !== 'string') {
    invalidCondition()
  }
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_VALUE_LENGTH) {
    invalidCondition()
  }
  return trimmed
}

function parseNode(raw: unknown, depth: number, state: { nodes: number }): Predicate {
  state.nodes += 1
  if (depth > MAX_DEPTH || state.nodes > MAX_NODES) {
    invalidCondition()
  }
  if (!isPlainObject(raw)) {
    invalidCondition()
  }

  const keys = Object.keys(raw)
  if (keys.length === 1) {
    const combinatorKey = keys[0]
    if (combinatorKey === 'all' || combinatorKey === 'any') {
      const rawChildren = raw[combinatorKey]
      if (
        !Array.isArray(rawChildren) ||
        rawChildren.length < 1 ||
        rawChildren.length > MAX_CHILDREN
      ) {
        invalidCondition()
      }
      const parsedChildren: { node: Predicate; json: string }[] = []
      for (let i = 0; i < rawChildren.length; i += 1) {
        if (!Object.hasOwn(rawChildren, i)) {
          invalidCondition()
        }
        const childNode = parseNode(rawChildren[i], depth + 1, state)
        parsedChildren.push({ node: childNode, json: JSON.stringify(childNode) })
      }
      parsedChildren.sort((a, b) => compareCodeUnits(a.json, b.json))
      const sorted = parsedChildren.map((entry) => entry.node)
      return combinatorKey === 'all' ? { all: sorted } : { any: sorted }
    }

    if (combinatorKey === 'not') {
      const childNode = parseNode(raw.not, depth + 1, state)
      return { not: childNode }
    }

    invalidCondition()
  }

  if (!Object.hasOwn(raw, 'field') || !Object.hasOwn(raw, 'op') || !Object.hasOwn(raw, 'value')) {
    invalidCondition()
  }

  const field = raw.field
  if (!isRuleField(field)) {
    invalidCondition()
  }

  const multi = isMultiValuedField(field)
  let scope: RuleScope = 'any'
  if (multi) {
    for (const key of keys) {
      if (key !== 'field' && key !== 'op' && key !== 'value' && key !== 'scope') {
        invalidCondition()
      }
    }
    if (Object.hasOwn(raw, 'scope')) {
      const rawScope = raw.scope
      if (rawScope === 'any' || rawScope === 'all') {
        scope = rawScope
      } else if (rawScope !== undefined) {
        invalidCondition()
      }
    }
  } else if (keys.length !== 3) {
    invalidCondition()
  }

  const op = raw.op
  if (op === 'eq' || op === 'contains') {
    const value = parseTrimmedValue(raw.value)
    return multi ? { field, op, value, scope } : { field, op, value }
  }

  if (op === 'in') {
    const rawValues = raw.value
    if (
      !Array.isArray(rawValues) ||
      rawValues.length < 1 ||
      rawValues.length > MAX_IN_VALUES
    ) {
      invalidCondition()
    }
    const uniqueValues = new Set<string>()
    for (let i = 0; i < rawValues.length; i += 1) {
      if (!Object.hasOwn(rawValues, i)) {
        invalidCondition()
      }
      uniqueValues.add(parseTrimmedValue(rawValues[i]))
    }
    const values = Array.from(uniqueValues).sort(compareCodeUnits)
    return multi ? { field, op: 'in', value: values, scope } : { field, op: 'in', value: values }
  }

  invalidCondition()
}

export function parsePredicate(raw: unknown): Predicate {
  return parseNode(raw, 1, { nodes: 0 })
}

function kleeneNot(value: boolean | null): boolean | null {
  return value === null ? null : !value
}

function kleeneAnd(values: readonly (boolean | null)[]): boolean | null {
  let hasNull = false
  for (const value of values) {
    if (value === false) {
      return false
    }
    if (value === null) {
      hasNull = true
    }
  }
  return hasNull ? null : true
}

function kleeneOr(values: readonly (boolean | null)[]): boolean | null {
  let hasNull = false
  for (const value of values) {
    if (value === true) {
      return true
    }
    if (value === null) {
      hasNull = true
    }
  }
  return hasNull ? null : false
}

function evaluateScalarValue(leaf: Leaf, factValue: string): boolean | null {
  if (factValue.trim().length === 0) {
    return null
  }
  if (leaf.op === 'eq') {
    return factValue === leaf.value
  }
  if (leaf.op === 'contains') {
    return factValue.includes(leaf.value)
  }
  return leaf.value.includes(factValue)
}

function evaluateLeaf(leaf: Leaf, facts: RuleFacts): boolean | null {
  if (!Object.hasOwn(facts, leaf.field)) {
    return null
  }
  const rawFact = facts[leaf.field]
  if (rawFact === undefined) {
    return null
  }

  if (isMultiValuedField(leaf.field)) {
    if (!Array.isArray(rawFact) || rawFact.length === 0) {
      return null
    }
    const results: (boolean | null)[] = []
    for (const element of rawFact) {
      if (typeof element !== 'string') {
        results.push(null)
      } else {
        results.push(evaluateScalarValue(leaf, element))
      }
    }
    const scope: RuleScope = leaf.scope ?? 'any'
    return scope === 'all' ? kleeneAnd(results) : kleeneOr(results)
  }

  if (typeof rawFact !== 'string') {
    return null
  }
  return evaluateScalarValue(leaf, rawFact)
}

export function evaluate(p: Predicate, facts: RuleFacts): boolean | null {
  if ('all' in p) {
    if (p.all.length === 0) {
      return null
    }
    return kleeneAnd(p.all.map((child) => evaluate(child, facts)))
  }
  if ('any' in p) {
    if (p.any.length === 0) {
      return null
    }
    return kleeneOr(p.any.map((child) => evaluate(child, facts)))
  }
  if ('not' in p) {
    return kleeneNot(evaluate(p.not, facts))
  }
  return evaluateLeaf(p, facts)
}

export function predicateDigest(p: Predicate): string {
  const canonical = parsePredicate(p)
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

// Descriptions follow a reading order, not the canonical order: source and type first, then people and wording, groups last.
const readingOrder: readonly RuleField[] = ['recognizer', 'entityType', 'category', 'counterparty', 'conversation', 'title']
function readingRank(p: Predicate): number {
  if ('all' in p || 'any' in p) return readingOrder.length
  if ('not' in p) return readingOrder.length + 1
  return readingOrder.indexOf(p.field)
}
function inReadingOrder(children: readonly Predicate[]): Predicate[] {
  return children.map((child, index) => ({ child, index }))
    .sort((a, b) => readingRank(a.child) - readingRank(b.child) || a.index - b.index).map((entry) => entry.child)
}

function renderPredicate(
  p: Predicate,
  label: (field: RuleField, value: string) => string,
  nestedGroup: boolean,
): string {
  if ('all' in p) {
    const joined = inReadingOrder(p.all).map((child) => renderPredicate(child, label, p.all.length > 1)).join('，且')
    return nestedGroup && p.all.length > 1 ? `（${joined}）` : joined
  }
  if ('any' in p) {
    const joined = inReadingOrder(p.any).map((child) => renderPredicate(child, label, p.any.length > 1)).join('，或')
    return nestedGroup && p.any.length > 1 ? `（${joined}）` : joined
  }
  if ('not' in p) {
    return `不满足（${renderPredicate(p.not, label, false)}）`
  }

  const fieldText = fieldLabels[p.field]
  const opText = operatorLabels[p.op]
  if (p.op === 'in') {
    const formattedValues = p.value.map((v) => `「${label(p.field, v)}」`).join('、')
    return `${fieldText}${opText}${formattedValues}`
  }
  return `${fieldText}${opText}「${label(p.field, p.value)}」`
}

export function describe(p: Predicate, label: (field: RuleField, value: string) => string): string {
  const rendered = renderPredicate(p, label, false)
  if (rendered.length <= MAX_DESCRIPTION_LENGTH) {
    return rendered
  }
  let cut = MAX_DESCRIPTION_LENGTH - 1
  const lastUnit = rendered.charCodeAt(cut - 1)
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    cut -= 1
  }
  return `${rendered.slice(0, cut)}…`
}

function extractUsableScalar(raw: string | readonly string[] | undefined): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_VALUE_LENGTH) {
    return null
  }
  return trimmed
}

function extractUsableSingleton(raw: string | readonly string[] | undefined): string | null {
  if (!Array.isArray(raw) || raw.length !== 1) {
    return null
  }
  const only = raw[0]
  if (typeof only !== 'string') {
    return null
  }
  const trimmed = only.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_VALUE_LENGTH) {
    return null
  }
  return trimmed
}

function hasSharedCounterparty(similar: readonly RuleFacts[], target: string): boolean {
  for (const item of similar) {
    const list = item.counterparty
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (typeof entry === 'string' && entry.trim() === target) {
          return true
        }
      }
    }
  }
  return false
}

export function propose(
  origin: RuleFacts,
  similar: readonly RuleFacts[],
): { conditions: { leaf: Leaf; selected: boolean }[]; predicate: Predicate } {
  const conditions: { leaf: Leaf; selected: boolean }[] = []

  const scalarDefaults = ['recognizer', 'category', 'entityType'] as const
  for (const field of scalarDefaults) {
    const val = extractUsableScalar(origin[field])
    if (val !== null) {
      conditions.push({
        leaf: { field, op: 'eq', value: val },
        selected: true,
      })
    }
  }

  const counterpartyVal = extractUsableSingleton(origin.counterparty)
  if (counterpartyVal !== null) {
    conditions.push({
      leaf: { field: 'counterparty', op: 'eq', value: counterpartyVal, scope: 'any' },
      selected: hasSharedCounterparty(similar, counterpartyVal),
    })
  }

  const conversationVal = extractUsableSingleton(origin.conversation)
  if (conversationVal !== null) {
    conditions.push({
      leaf: { field: 'conversation', op: 'eq', value: conversationVal, scope: 'any' },
      selected: false,
    })
  }

  if (typeof origin.title === 'string') {
    const trimmedTitle = origin.title.trim()
    if (trimmedTitle.length >= 4) {
      let end = Math.min(12, trimmedTitle.length)
      const boundaryCode = trimmedTitle.charCodeAt(end - 1)
      if (end < trimmedTitle.length && boundaryCode >= 0xd800 && boundaryCode <= 0xdbff) {
        end -= 1
      }
      const snippet = trimmedTitle.slice(0, end).trim()
      if (snippet.length >= 1 && snippet.length <= MAX_VALUE_LENGTH) {
        conditions.push({
          leaf: { field: 'title', op: 'contains', value: snippet },
          selected: false,
        })
      }
    }
  }

  if (conditions.length === 0) {
    throw new CorrectionError(422, 'Item has no rule facts')
  }

  if (!conditions.some((c) => c.selected)) {
    const first = conditions[0]
    if (first === undefined) {
      throw new CorrectionError(422, 'Item has no rule facts')
    }
    first.selected = true
  }

  const selectedLeaves = conditions.filter((c) => c.selected).map((c) => c.leaf)
  const predicate = parsePredicate({ all: selectedLeaves })

  return { conditions, predicate }
}
