import assert from 'node:assert/strict'
import { it } from 'node:test'
import { CorrectionError } from '../knowledge/correction.ts'
import {
  describe,
  evaluate,
  parsePredicate,
  predicateDigest,
  propose,
} from '../rules/predicate.ts'
import type { Predicate, RuleFacts, RuleField } from '../rules/predicate.ts'

function assertRejects400(raw: unknown, label: string): void {
  assert.throws(
    () => parsePredicate(raw),
    (err: unknown) => {
      assert.ok(err instanceof CorrectionError, `${label}: expected CorrectionError`)
      assert.equal(err.status, 400, `${label}: expected status 400`)
      assert.equal(err.message, 'Invalid rule condition', `${label}: expected error message`)
      return true
    },
    label,
  )
}

it('rejects malformed predicate shapes with CorrectionError 400', () => {
  class FakePredicateInstance {
    field = 'category'
    op = 'eq'
    value = 'subscription'
  }

  const validLeaf = { field: 'category', op: 'eq', value: 'subscription' }

  // 1. null
  assertRejects400(null, 'null root')

  // 2. array at the root
  assertRejects400([validLeaf], 'array root')

  // 3. class instance
  assertRejects400(new FakePredicateInstance(), 'class instance')

  // 4. empty all
  assertRejects400({ all: [] }, 'empty all')

  // 5. 9 children
  assertRejects400(
    {
      all: Array.from({ length: 9 }, (_, i) => ({
        field: 'category',
        op: 'eq',
        value: `cat-${i}`,
      })),
    },
    '9 children',
  )

  // 6. depth 6 (5 nested `not` combinators + 1 leaf = depth 6; verify depth 5 passes)
  const depth5 = { not: { not: { not: { not: validLeaf } } } }
  assert.ok(parsePredicate(depth5))
  const depth6 = { not: depth5 }
  assertRejects400(depth6, 'depth 6')

  // 7. 17 nodes (1 root all + 2 any groups + 8 leaves + 6 leaves = 17 nodes at depth 3)
  const makeLeaves = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      field: 'title',
      op: 'contains',
      value: `${prefix}-${i}`,
    }))
  assert.ok(
    parsePredicate({
      all: [{ any: makeLeaves('a', 8) }, { any: makeLeaves('b', 5) }],
    }),
  )
  assertRejects400(
    {
      all: [{ any: makeLeaves('a', 8) }, { any: makeLeaves('b', 6) }],
    },
    '17 nodes',
  )

  // 8. unknown field
  assertRejects400({ field: 'currency', op: 'eq', value: 'CNY' }, 'unknown field')

  // 9. op regex
  assertRejects400({ field: 'title', op: 'regex', value: '^INV-[0-9]+' }, 'op regex')

  // 10. blank value
  assertRejects400({ field: 'title', op: 'eq', value: '   \t\n  ' }, 'blank value')

  // 11. 129-character value (verify 128 after trimming passes)
  assert.ok(parsePredicate({ field: 'title', op: 'eq', value: `  ${'a'.repeat(128)}  ` }))
  assertRejects400({ field: 'title', op: 'eq', value: 'a'.repeat(129) }, '129-character value')

  // 12. 11 in-values
  assertRejects400(
    {
      field: 'category',
      op: 'in',
      value: Array.from({ length: 11 }, (_, i) => `kind-${i}`),
    },
    '11 in-values',
  )

  // 13. scope on scalar field title
  assertRejects400(
    { field: 'title', op: 'contains', value: 'receipt', scope: 'any' },
    'scope on title',
  )

  // 14. extra key on leaf
  assertRejects400(
    { field: 'category', op: 'eq', value: 'subscription', caseSensitive: true },
    'extra key',
  )

  // 15. combinator object with two keys
  assertRejects400(
    {
      all: [validLeaf],
      any: [{ field: 'recognizer', op: 'eq', value: 'mail' }],
    },
    'combinator with two keys',
  )
})

it('produces identical canonical form and predicateDigest across equivalent variants', () => {
  const nullProtoLeaf = Object.assign(Object.create(null) as Record<string, unknown>, {
    value: '  codebase  ',
    op: 'eq',
    field: 'recognizer',
  })

  const variantA = parsePredicate({
    all: [
      {
        any: [
          { field: 'counterparty', op: 'eq', value: '  user-42 ' },
          { field: 'category', op: 'in', value: ['  travel ', 'meal', 'travel', '  alert '] },
        ],
      },
      nullProtoLeaf,
    ],
  })

  const variantB = parsePredicate({
    all: [
      { field: 'recognizer', op: 'eq', value: 'codebase' },
      {
        any: [
          { value: ['meal', 'alert', 'travel'], op: 'in', field: 'category' },
          { scope: 'any', value: 'user-42', op: 'eq', field: 'counterparty' },
        ],
      },
    ],
  })

  assert.deepEqual(variantA, variantB)
  const digestA = predicateDigest(variantA)
  const digestB = predicateDigest(variantB)
  assert.equal(digestA, digestB)
  assert.match(digestA, /^[0-9a-f]{64}$/)
})

it('evaluates Kleene NOT on absent, empty, or malformed scalar facts as null', () => {
  const p = parsePredicate({
    not: { field: 'category', op: 'eq', value: 'internal-transfer' },
  })

  assert.equal(evaluate(p, {}), null)
  assert.equal(evaluate(p, { category: '' }), null)
  assert.equal(evaluate(p, { category: ['internal-transfer'] }), null)
  assert.equal(evaluate(p, { category: 'utilities' }), true)
  assert.equal(evaluate(p, { category: 'internal-transfer' }), false)
})

it('evaluates any and all scope over counterparty arrays including empty arrays', () => {
  const anyScope = parsePredicate({
    field: 'counterparty',
    op: 'eq',
    value: 'cp-alice',
    scope: 'any',
  })
  const allScope = parsePredicate({
    field: 'counterparty',
    op: 'eq',
    value: 'cp-alice',
    scope: 'all',
  })

  assert.equal(evaluate(anyScope, {}), null)
  assert.equal(evaluate(allScope, {}), null)
  assert.equal(evaluate(anyScope, { counterparty: [] }), null)
  assert.equal(evaluate(allScope, { counterparty: [] }), null)

  assert.equal(evaluate(anyScope, { counterparty: ['cp-bob', 'cp-alice'] }), true)
  assert.equal(evaluate(allScope, { counterparty: ['cp-bob', 'cp-alice'] }), false)

  assert.equal(evaluate(anyScope, { counterparty: ['cp-alice', 'cp-alice'] }), true)
  assert.equal(evaluate(allScope, { counterparty: ['cp-alice', 'cp-alice'] }), true)

  assert.equal(evaluate(anyScope, { counterparty: ['cp-bob', 'cp-carol'] }), false)
  assert.equal(evaluate(allScope, { counterparty: ['cp-bob', 'cp-carol'] }), false)
})

it('short-circuits all with false+null to false and any with true+null to true', () => {
  const allRule = parsePredicate({
    all: [
      { field: 'category', op: 'eq', value: 'payroll' },
      { field: 'recognizer', op: 'eq', value: 'bank-feed' },
    ],
  })
  assert.equal(evaluate(allRule, { category: 'groceries' }), false)
  assert.equal(evaluate(allRule, { category: 'payroll' }), null)
  assert.equal(evaluate(allRule, { category: 'payroll', recognizer: 'bank-feed' }), true)

  const anyRule = parsePredicate({
    any: [
      { field: 'category', op: 'eq', value: 'payroll' },
      { field: 'recognizer', op: 'eq', value: 'bank-feed' },
    ],
  })
  assert.equal(evaluate(anyRule, { category: 'payroll' }), true)
  assert.equal(evaluate(anyRule, { category: 'groceries' }), null)
  assert.equal(evaluate(anyRule, { category: 'groceries', recognizer: 'manual' }), false)
})

it('describes nested not/any rules in Simplified Chinese and truncates past 200 characters', () => {
  const labels: Record<string, string> = {
    'category:mr': '合并请求',
    'recognizer:codebase': 'Codebase',
    'counterparty:bot-ci': 'CI 机器人',
    'entityType:pipeline': '流水线通知',
    'title:自动构建': '自动构建',
  }
  const resolveLabel = (field: RuleField, value: string): string =>
    labels[`${field}:${value}`] ?? value

  const simpleRule = parsePredicate({
    all: [
      { field: 'category', op: 'eq', value: 'mr' },
      { field: 'recognizer', op: 'eq', value: 'codebase' },
    ],
  })
  assert.equal(describe(simpleRule, resolveLabel), '来源是「Codebase」，且类别是「合并请求」')

  const nestedNotAny: Predicate = parsePredicate({
    all: [
      { field: 'category', op: 'eq', value: 'mr' },
      {
        not: {
          any: [
            { field: 'counterparty', op: 'eq', value: 'bot-ci', scope: 'any' },
            { field: 'title', op: 'contains', value: '自动构建' },
          ],
        },
      },
      {
        any: [
          { field: 'entityType', op: 'eq', value: 'pipeline' },
          { field: 'recognizer', op: 'eq', value: 'codebase' },
        ],
      },
    ],
  })

  assert.equal(
    describe(nestedNotAny, resolveLabel),
    '类别是「合并请求」，且（来源是「Codebase」，或业务类型是「流水线通知」），且不满足（对方是「CI 机器人」，或标题包含「自动构建」）',
  )

  const verboseRule = parsePredicate({
    all: Array.from({ length: 8 }, (_, i) => ({
      field: 'title',
      op: 'contains',
      value: `项目流水账单自动同步归档记录条目编号第${i + 1}组详细摘要说明文本内容`,
    })),
  })
  const truncated = describe(verboseRule, (_field, value) => value)
  assert.equal(truncated.length, 200)
  assert.ok(truncated.endsWith('…'))
})

it('proposes deterministic candidates, selects shared counterparty, falls back, and rejects empty facts with 422', () => {
  const origin: RuleFacts = {
    recognizer: '  codebase ',
    category: 'review',
    entityType: 'pull-request',
    counterparty: ['user-lin'],
    conversation: ['conv-77'],
    title: '  Chore: bump ledger schema version  ',
  }

  const unshared = propose(origin, [{ counterparty: ['user-other'] }])
  assert.deepEqual(
    unshared.conditions.map((c) => ({ field: c.leaf.field, op: c.leaf.op, selected: c.selected })),
    [
      { field: 'recognizer', op: 'eq', selected: true },
      { field: 'category', op: 'eq', selected: true },
      { field: 'entityType', op: 'eq', selected: true },
      { field: 'counterparty', op: 'eq', selected: false },
      { field: 'conversation', op: 'eq', selected: false },
      { field: 'title', op: 'contains', selected: false },
    ],
  )
  assert.deepEqual(
    unshared.conditions.map((c) => c.leaf.value),
    ['codebase', 'review', 'pull-request', 'user-lin', 'conv-77', 'Chore: bump'],
  )
  assert.deepEqual(
    unshared.predicate,
    parsePredicate({
      all: [
        { field: 'recognizer', op: 'eq', value: 'codebase' },
        { field: 'category', op: 'eq', value: 'review' },
        { field: 'entityType', op: 'eq', value: 'pull-request' },
      ],
    }),
  )

  const shared = propose(origin, [
    { counterparty: ['user-other'] },
    { counterparty: ['user-team', 'user-lin'] },
  ])
  assert.deepEqual(
    shared.conditions.map((c) => c.selected),
    [true, true, true, true, false, false],
  )
  assert.deepEqual(
    shared.predicate,
    parsePredicate({
      all: [
        { field: 'recognizer', op: 'eq', value: 'codebase' },
        { field: 'category', op: 'eq', value: 'review' },
        { field: 'entityType', op: 'eq', value: 'pull-request' },
        { field: 'counterparty', op: 'eq', value: 'user-lin', scope: 'any' },
      ],
    }),
  )

  // Fallback when only unselected-by-default candidates exist; multi-party and <4-char title skipped
  const fallback = propose(
    {
      counterparty: ['user-1', 'user-2'],
      conversation: ['conv-only'],
      title: '  hi  ',
    },
    [],
  )
  assert.deepEqual(fallback.conditions, [
    {
      leaf: { field: 'conversation', op: 'eq', value: 'conv-only', scope: 'any' },
      selected: true,
    },
  ])
  assert.deepEqual(fallback.predicate, {
    all: [{ field: 'conversation', op: 'eq', value: 'conv-only', scope: 'any' }],
  })

  // No usable facts -> CorrectionError 422
  for (const emptyFacts of [
    {},
    { counterparty: ['u1', 'u2'], conversation: [], title: ' ok ', category: '   ' },
  ] satisfies RuleFacts[]) {
    assert.throws(
      () => propose(emptyFacts, []),
      (err: unknown) => {
        assert.ok(err instanceof CorrectionError)
        assert.equal(err.status, 422)
        assert.equal(err.message, 'Item has no rule facts')
        return true
      },
    )
  }
})
