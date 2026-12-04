import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { CorrectionError } from '../knowledge/correction.ts'
import {
  IgnoreRules,
  ignoreRuleMigration,
  type RuleItem,
} from '../rules/ignore-rules.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = 1_700_000_000_000
const OWNER_A = 'owner-alpha'
const OWNER_B = 'owner-beta'
const PROJECT_A = 'project-alpha'
const PROJECT_B = 'project-beta'

const MATCH_PREDICATE = {
  all: [
    { field: 'recognizer', op: 'eq', value: 'codebase' },
    { field: 'category', op: 'eq', value: 'mr' },
  ],
}

const ALT_PREDICATE = {
  all: [
    { field: 'recognizer', op: 'eq', value: 'codebase' },
    { field: 'category', op: 'eq', value: 'issue' },
  ],
}

const MATCH_FACTS = { recognizer: 'codebase', category: 'mr' }
const NON_MATCH_FACTS = { recognizer: 'codebase', category: 'issue' }
const UNKNOWN_FACTS = { recognizer: 'codebase' }

function openMemoryDb(): { db: DatabaseSync; rules: IgnoreRules } {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(ignoreRuleMigration.sql)
  return { db, rules: new IgnoreRules(db) }
}

function makeItem(id: string, overrides: Partial<RuleItem> = {}): RuleItem {
  return {
    id,
    project: PROJECT_A,
    state: 'pending_me',
    at: NOW - 1000,
    version: 'v1',
    title: `Synthetic item ${id}`,
    facts: MATCH_FACTS,
    ...overrides,
  }
}

function makeBaseItems(project: string = PROJECT_A, prefix: string = 'item'): RuleItem[] {
  return [
    makeItem(`${prefix}-1`, {
      project,
      state: 'pending_me',
      at: NOW - 1000,
      facts: MATCH_FACTS,
    }),
    makeItem(`${prefix}-2`, {
      project,
      state: 'pending_me',
      at: NOW - 2000,
      facts: NON_MATCH_FACTS,
    }),
    makeItem(`${prefix}-3`, {
      project,
      state: 'done',
      at: NOW - 3000,
      facts: NON_MATCH_FACTS,
    }),
    makeItem(`${prefix}-4`, {
      project,
      state: 'waiting_other',
      at: NOW - 4000,
      facts: NON_MATCH_FACTS,
    }),
  ]
}

function tableCounts(db: DatabaseSync): Record<string, number> {
  const tables = [
    'ignore_rules',
    'ignore_rule_baseline',
    'ignore_rule_effects',
    'ignore_rule_requests',
  ] as const
  const counts: Record<string, number> = {}
  for (const table of tables) {
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()
    counts[table] = row === undefined ? 0 : Number(row['cnt'])
  }
  return counts
}

function expectCorrectionError(
  status: number,
  message?: string,
): (err: unknown) => boolean {
  return (err: unknown): boolean => {
    assert.ok(
      err instanceof CorrectionError,
      `Expected CorrectionError, got ${String(err)}`,
    )
    assert.equal(err.status, status)
    if (message !== undefined) {
      assert.equal(err.message, message)
    }
    return true
  }
}

it('dryRun writes nothing and enforces window, origin inclusion, and sorting', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items: RuleItem[] = [
      makeItem('item-c', { at: NOW - 10 * DAY_MS, state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('item-a', { at: NOW - 7 * DAY_MS, state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('item-b', { at: NOW, state: 'done', facts: MATCH_FACTS }),
      makeItem('item-d', { at: NOW - 1 * DAY_MS, state: 'snoozed', facts: NON_MATCH_FACTS }),
      makeItem('item-e', { at: NOW - 2 * DAY_MS, state: 'waiting_other', facts: NON_MATCH_FACTS }),
      makeItem('item-f', { at: NOW - 3 * DAY_MS, state: 'ignored', facts: NON_MATCH_FACTS }),
      makeItem('item-old', { at: NOW - 7 * DAY_MS - 1, state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('item-future', { at: NOW + 1, state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('item-other-proj', { project: PROJECT_B, at: NOW - 1000, facts: MATCH_FACTS }),
    ]

    const beforeEmpty = tableCounts(db)
    assert.deepEqual(beforeEmpty, {
      ignore_rules: 0,
      ignore_rule_baseline: 0,
      ignore_rule_effects: 0,
      ignore_rule_requests: 0,
    })

    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-c' },
      items,
      NOW,
    )

    assert.equal(dry.total, 6)
    assert.equal(dry.sample, 'ok')
    assert.equal(dry.blocked, null)
    assert.equal(dry.unknown, 0)
    assert.deepEqual(dry.expected, [
      { id: 'item-b', title: 'Synthetic item item-b', state: 'done' },
    ])
    assert.deepEqual(dry.affected, [
      { id: 'item-a', title: 'Synthetic item item-a', state: 'pending_me' },
      { id: 'item-c', title: 'Synthetic item item-c', state: 'pending_me' },
    ])
    assert.deepEqual(tableCounts(db), beforeEmpty)

    assert.throws(
      () =>
        rules.dryRun(
          OWNER_A,
          PROJECT_A,
          { predicate: MATCH_PREDICATE, origin: 'missing' },
          items,
          NOW,
        ),
      expectCorrectionError(404, 'Not found'),
    )
    assert.throws(
      () =>
        rules.dryRun(
          OWNER_A,
          PROJECT_A,
          { predicate: MATCH_PREDICATE, origin: 'item-other-proj' },
          items,
          NOW,
        ),
      expectCorrectionError(404, 'Not found'),
    )
    assert.deepEqual(tableCounts(db), beforeEmpty)

    rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-c',
        description: 'Ignore codebase MR items',
        proof: dry.proof,
        acknowledged: ['item-a', 'item-c'],
      },
      items,
      NOW,
    )
    const afterActivate = tableCounts(db)
    rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-c' },
      items,
      NOW,
    )
    assert.deepEqual(tableCounts(db), afterActivate)
  } finally {
    db.close()
  }
})

it('proof changes when version, state, or project item set changes and activate fails with 409', () => {
  const { db, rules } = openMemoryDb()
  try {
    const baseItems = makeBaseItems()
    const baseDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      baseItems,
      NOW,
    )
    assert.equal(baseDry.blocked, null)

    const versionChanged = baseItems.map((item) =>
      item.id === 'item-2' ? { ...item, version: 'v2' } : item,
    )
    const dryVersion = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      versionChanged,
      NOW,
    )
    assert.notEqual(dryVersion.proof, baseDry.proof)
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Stale version test',
            proof: baseDry.proof,
            acknowledged: ['item-1'],
          },
          versionChanged,
          NOW,
        ),
      expectCorrectionError(409, 'Dry run is stale'),
    )

    const stateChanged = baseItems.map((item) =>
      item.id === 'item-2' ? { ...item, state: 'done' as const } : item,
    )
    const dryState = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      stateChanged,
      NOW,
    )
    assert.notEqual(dryState.proof, baseDry.proof)
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Stale state test',
            proof: baseDry.proof,
            acknowledged: ['item-1'],
          },
          stateChanged,
          NOW,
        ),
      expectCorrectionError(409, 'Dry run is stale'),
    )

    const withOutOfWindowItem = [
      ...baseItems,
      makeItem('item-old', { at: NOW - 10 * DAY_MS, facts: NON_MATCH_FACTS }),
    ]
    const dryAdded = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      withOutOfWindowItem,
      NOW,
    )
    assert.notEqual(dryAdded.proof, baseDry.proof)
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Stale project set add test',
            proof: baseDry.proof,
            acknowledged: ['item-1'],
          },
          withOutOfWindowItem,
          NOW,
        ),
      expectCorrectionError(409, 'Dry run is stale'),
    )

    const removedItem = baseItems.slice(0, 3)
    const dryRemoved = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      removedItem,
      NOW,
    )
    assert.notEqual(dryRemoved.proof, baseDry.proof)
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Stale project set remove test',
            proof: baseDry.proof,
            acknowledged: ['item-1'],
          },
          removedItem,
          NOW,
        ),
      expectCorrectionError(409, 'Dry run is stale'),
    )

    assert.deepEqual(tableCounts(db), {
      ignore_rules: 0,
      ignore_rule_baseline: 0,
      ignore_rule_effects: 0,
      ignore_rule_requests: 0,
    })
  } finally {
    db.close()
  }
})

it('handles over_half with 6 items, small sample with 2 items, example_missing, and unknown counting', () => {
  const { db, rules } = openMemoryDb()
  try {
    const sixOverHalf: RuleItem[] = [
      makeItem('m1', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('m2', { state: 'snoozed', facts: MATCH_FACTS }),
      makeItem('m3', { state: 'done', facts: MATCH_FACTS }),
      makeItem('m4', { state: 'ignored', facts: MATCH_FACTS }),
      makeItem('n1', { state: 'pending_me', facts: NON_MATCH_FACTS }),
      makeItem('n2', { state: 'done', facts: NON_MATCH_FACTS }),
    ]
    const overHalfDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'm1' },
      sixOverHalf,
      NOW,
    )
    assert.equal(overHalfDry.total, 6)
    assert.equal(overHalfDry.sample, 'ok')
    assert.equal(overHalfDry.blocked, 'over_half')
    assert.equal(overHalfDry.expected.length, 2)
    assert.equal(overHalfDry.affected.length, 2)
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'm1',
            description: 'Blocked over half',
            proof: overHalfDry.proof,
            acknowledged: ['m1', 'm2'],
          },
          sixOverHalf,
          NOW,
        ),
      expectCorrectionError(409, 'Rule blocked: over_half'),
    )

    const sixExactHalf = sixOverHalf.map((item) =>
      item.id === 'm4' ? { ...item, facts: NON_MATCH_FACTS } : item,
    )
    const exactHalfDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'm1' },
      sixExactHalf,
      NOW,
    )
    assert.equal(exactHalfDry.total, 6)
    assert.equal(exactHalfDry.sample, 'ok')
    assert.equal(exactHalfDry.blocked, null)

    const twoItems: RuleItem[] = [
      makeItem('s1', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('s2', { state: 'waiting_other', facts: MATCH_FACTS }),
    ]
    const smallDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 's1' },
      twoItems,
      NOW,
    )
    assert.equal(smallDry.total, 2)
    assert.equal(smallDry.sample, 'small')
    assert.equal(smallDry.blocked, null)
    const smallActivated = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 's1',
        description: 'Small sample rule',
        proof: smallDry.proof,
        acknowledged: ['s2', 's1'],
      },
      twoItems,
      NOW,
    )
    assert.deepEqual(smallActivated.ignored, ['s1', 's2'])

    const missingExampleItems: RuleItem[] = [
      makeItem('o1', { state: 'pending_me', facts: NON_MATCH_FACTS }),
      makeItem('x1', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('x2', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('x3', { state: 'pending_me', facts: MATCH_FACTS }),
    ]
    const missingDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'o1' },
      missingExampleItems,
      NOW,
    )
    assert.equal(missingDry.blocked, 'example_missing')
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'o1',
            description: 'Missing example',
            proof: missingDry.proof,
            acknowledged: ['x1', 'x2', 'x3'],
          },
          missingExampleItems,
          NOW,
        ),
      expectCorrectionError(409, 'Rule blocked: example_missing'),
    )

    const unknownOriginDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'uo' },
      [makeItem('uo', { facts: UNKNOWN_FACTS })],
      NOW,
    )
    assert.equal(unknownOriginDry.blocked, 'example_missing')
    assert.equal(unknownOriginDry.unknown, 1)

    const unknownItems: RuleItem[] = [
      makeItem('u-origin', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('u-1', { state: 'pending_me', facts: UNKNOWN_FACTS }),
      makeItem('u-2', { state: 'done', facts: {} }),
      makeItem('u-3', { state: 'pending_me', facts: NON_MATCH_FACTS }),
      makeItem('u-4', { state: 'ignored', facts: NON_MATCH_FACTS }),
    ]
    const unknownDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'u-origin' },
      unknownItems,
      NOW,
    )
    assert.equal(unknownDry.total, 5)
    assert.equal(unknownDry.unknown, 2)
    assert.equal(unknownDry.expected.length, 0)
    assert.deepEqual(
      unknownDry.affected.map((item) => item.id),
      ['u-origin'],
    )
    assert.equal(unknownDry.blocked, null)
  } finally {
    db.close()
  }
})

it('rejects acknowledgement mismatches (409), duplicate acknowledgements (400), and invalid request fields (400)', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items: RuleItem[] = [
      makeItem('a1', { state: 'pending_me', facts: MATCH_FACTS }),
      makeItem('a2', { state: 'waiting_other', facts: MATCH_FACTS }),
      makeItem('a3', { state: 'done', facts: NON_MATCH_FACTS }),
      makeItem('a4', { state: 'pending_me', facts: NON_MATCH_FACTS }),
      makeItem('a5', { state: 'ignored', facts: NON_MATCH_FACTS }),
    ]
    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'a1' },
      items,
      NOW,
    )
    assert.equal(dry.blocked, null)

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Missing ack',
            proof: dry.proof,
            acknowledged: ['a1'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(409, 'Affected items must be confirmed'),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Extra ack',
            proof: dry.proof,
            acknowledged: ['a1', 'a2', 'a4'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(409, 'Affected items must be confirmed'),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Wrong ack',
            proof: dry.proof,
            acknowledged: ['a1', 'a4'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(409, 'Affected items must be confirmed'),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Duplicate ack same length',
            proof: dry.proof,
            acknowledged: ['a1', 'a1'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(400),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Duplicate ack with all affected',
            proof: dry.proof,
            acknowledged: ['a1', 'a2', 'a1'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(400),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: 'not-a-uuid',
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'Bad request id',
            proof: dry.proof,
            acknowledged: ['a1', 'a2'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(400),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: '   ',
            proof: dry.proof,
            acknowledged: ['a1', 'a2'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(400),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'a1',
            description: 'x'.repeat(201),
            proof: dry.proof,
            acknowledged: ['a1', 'a2'],
          },
          items,
          NOW,
        ),
      expectCorrectionError(400),
    )

    assert.deepEqual(tableCounts(db), {
      ignore_rules: 0,
      ignore_rule_baseline: 0,
      ignore_rule_effects: 0,
      ignore_rule_requests: 0,
    })
  } finally {
    db.close()
  }
})

it('ignores confirmed and new open matching items, excludes baseline and new done items, and keeps first effect', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items = makeBaseItems()
    const dry1 = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW,
    )
    const act1 = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: '  Ignore MR pings  ',
        proof: dry1.proof,
        acknowledged: ['item-1'],
      },
      items,
      NOW,
    )

    assert.equal(act1.replayed, false)
    assert.deepEqual(act1.ignored, ['item-1'])
    assert.match(act1.rule.id, /^rule_[0-9a-f]{24}$/)
    assert.equal(act1.rule.version, 1)
    assert.equal(act1.rule.status, 'active')
    assert.equal(act1.rule.description, 'Ignore MR pings')
    assert.equal(act1.rule.effects, 1)

    const confirmedEffect = rules.effect(OWNER_A, 'item-1')
    assert.deepEqual(confirmedEffect, {
      ruleId: act1.rule.id,
      ruleVersion: 1,
      description: 'Ignore MR pings',
      reason: 'confirmed',
      at: NOW,
      itemVersion: 'v1',
    })
    assert.deepEqual(
      rules.apply(OWNER_A, makeItem('item-1', { version: 'v9' }), NOW + 100),
      confirmedEffect,
    )

    const baselineNowMatching = makeItem('item-2', {
      state: 'pending_me',
      version: 'v2',
      facts: MATCH_FACTS,
    })
    assert.equal(rules.apply(OWNER_A, baselineNowMatching, NOW + 1000), undefined)
    assert.equal(rules.effect(OWNER_A, 'item-2'), undefined)

    const newOpen = makeItem('item-new-open', {
      state: 'pending_me',
      version: 'v3',
      facts: MATCH_FACTS,
    })
    assert.equal(rules.apply(OWNER_A, newOpen, NOW - 1), undefined)

    const applied = rules.apply(OWNER_A, newOpen, NOW + 2000)
    assert.deepEqual(applied, {
      ruleId: act1.rule.id,
      ruleVersion: 1,
      description: 'Ignore MR pings',
      reason: 'new_item',
      at: NOW + 2000,
      itemVersion: 'v3',
    })

    const newUnknown = makeItem('item-new-unknown', {
      state: 'pending_me',
      facts: UNKNOWN_FACTS,
    })
    assert.equal(rules.apply(OWNER_A, newUnknown, NOW + 2500), undefined)

    const newDone = makeItem('item-new-done', {
      state: 'done',
      facts: MATCH_FACTS,
    })
    assert.equal(rules.apply(OWNER_A, newDone, NOW + 3000), undefined)
    assert.equal(rules.effect(OWNER_A, 'item-new-done'), undefined)

    const itemsForRule2: RuleItem[] = [
      newOpen,
      makeItem('item-2', { state: 'pending_me', facts: NON_MATCH_FACTS }),
      makeItem('item-3', { state: 'done', facts: NON_MATCH_FACTS }),
      makeItem('item-4', { state: 'waiting_other', facts: NON_MATCH_FACTS }),
    ]
    const dry2 = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-new-open' },
      itemsForRule2,
      NOW + 4000,
    )
    const act2 = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-new-open',
        description: 'Second matching rule',
        proof: dry2.proof,
        acknowledged: ['item-new-open'],
      },
      itemsForRule2,
      NOW + 4000,
    )
    assert.deepEqual(act2.ignored, [])
    assert.equal(act2.rule.effects, 0)
    assert.equal(rules.effect(OWNER_A, 'item-new-open')?.ruleId, act1.rule.id)

    const listed = rules.list(OWNER_A)
    assert.deepEqual(
      listed.map((r) => ({ id: r.id, effects: r.effects })),
      [
        { id: act2.rule.id, effects: 0 },
        { id: act1.rule.id, effects: 2 },
      ],
    )

    const detail = rules.view(OWNER_A, act1.rule.id)
    assert.ok(detail !== undefined)
    assert.equal(detail.effects, 2)
    assert.deepEqual(detail.items, [
      { id: 'item-1', reason: 'confirmed', at: NOW },
      { id: 'item-new-open', reason: 'new_item', at: NOW + 2000 },
    ])

    const bothMatch = rules.apply(
      OWNER_A,
      makeItem('item-both-rules', { state: 'waiting_other', facts: MATCH_FACTS }),
      NOW + 5000,
    )
    assert.equal(bothMatch?.ruleId, act1.rule.id)
  } finally {
    db.close()
  }
})

it('replays activation after disable and remove and rejects requestId reuse with a different payload', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items = makeBaseItems()
    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW,
    )
    const requestId = randomUUID()
    const original = rules.activate(
      OWNER_A,
      {
        requestId,
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Original description',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      items,
      NOW,
    )

    rules.disable(
      OWNER_A,
      { requestId: randomUUID(), id: original.rule.id, baseVersion: 1 },
      items,
      NOW + 1000,
    )

    const replayAfterDisable = rules.activate(
      OWNER_A,
      {
        requestId,
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Original description',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      [],
      NOW - 5000,
    )
    assert.equal(replayAfterDisable.replayed, true)
    assert.deepEqual(replayAfterDisable.rule, original.rule)
    assert.deepEqual(replayAfterDisable.ignored, original.ignored)

    rules.remove(
      OWNER_A,
      { requestId: randomUUID(), id: original.rule.id, baseVersion: 2 },
      items,
      NOW + 2000,
    )

    const replayAfterRemove = rules.activate(
      OWNER_A,
      {
        requestId,
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Original description',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      [],
      NOW - 5000,
    )
    assert.equal(replayAfterRemove.replayed, true)
    assert.deepEqual(replayAfterRemove.rule, original.rule)
    assert.deepEqual(replayAfterRemove.ignored, original.ignored)

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId,
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Different description',
            proof: dry.proof,
            acknowledged: ['item-1'],
          },
          items,
          NOW + 3000,
        ),
      expectCorrectionError(409, 'Request ID already used'),
    )

    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId,
            project: PROJECT_A,
            predicate: ALT_PREDICATE,
            origin: 'item-1',
            description: 'Original description',
            proof: dry.proof,
            acknowledged: ['item-1'],
          },
          items,
          NOW + 3000,
        ),
      expectCorrectionError(409, 'Request ID already used'),
    )

    assert.throws(
      () =>
        rules.disable(
          OWNER_A,
          { requestId, id: original.rule.id, baseVersion: 1 },
          items,
          NOW + 3000,
        ),
      expectCorrectionError(409, 'Request ID already used'),
    )
  } finally {
    db.close()
  }
})

it('disable materialises unread new items, stops future apply, and preserves prior effects', () => {
  const { db, rules } = openMemoryDb()
  try {
    const baseItems = makeBaseItems()
    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      baseItems,
      NOW,
    )
    const activated = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Materialise on disable',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      baseItems,
      NOW,
    )

    const itemsAtDisable: RuleItem[] = [
      makeItem('item-1'),
      makeItem('item-2', { version: 'v2', facts: MATCH_FACTS }),
      makeItem('item-3', { state: 'done', facts: NON_MATCH_FACTS }),
      makeItem('item-4', { state: 'waiting_other', facts: NON_MATCH_FACTS }),
      makeItem('item-unread-open', {
        state: 'snoozed',
        version: 'v7',
        facts: MATCH_FACTS,
      }),
      makeItem('item-unread-done', { state: 'done', facts: MATCH_FACTS }),
      makeItem('item-unread-other-proj', {
        project: PROJECT_B,
        facts: MATCH_FACTS,
      }),
    ]

    const disableReqId = randomUUID()
    const disabled = rules.disable(
      OWNER_A,
      { requestId: disableReqId, id: activated.rule.id, baseVersion: 1 },
      itemsAtDisable,
      NOW + 5000,
    )

    assert.equal(disabled.status, 'disabled')
    assert.equal(disabled.version, 2)
    assert.equal(disabled.updatedAt, NOW + 5000)
    assert.equal(disabled.effects, 2)

    const unreadEffect = rules.effect(OWNER_A, 'item-unread-open')
    assert.deepEqual(unreadEffect, {
      ruleId: activated.rule.id,
      ruleVersion: 1,
      description: 'Materialise on disable',
      reason: 'new_item',
      at: NOW + 5000,
      itemVersion: 'v7',
    })
    assert.equal(rules.effect(OWNER_A, 'item-2'), undefined)
    assert.equal(rules.effect(OWNER_A, 'item-unread-done'), undefined)
    assert.equal(rules.effect(OWNER_A, 'item-unread-other-proj'), undefined)

    const afterDisable = makeItem('item-after-disable', {
      state: 'pending_me',
      facts: MATCH_FACTS,
    })
    assert.equal(rules.apply(OWNER_A, afterDisable, NOW + 6000), undefined)
    assert.equal(rules.effect(OWNER_A, 'item-after-disable'), undefined)

    assert.equal(rules.apply(OWNER_A, makeItem('item-1'), NOW + 6000)?.reason, 'confirmed')
    assert.deepEqual(
      rules.apply(OWNER_A, makeItem('item-unread-open'), NOW + 6000),
      unreadEffect,
    )

    const replayedDisable = rules.disable(
      OWNER_A,
      { requestId: disableReqId, id: activated.rule.id, baseVersion: 1 },
      [],
      NOW,
    )
    assert.deepEqual(replayedDisable, disabled)

    assert.throws(
      () =>
        rules.disable(
          OWNER_A,
          { requestId: randomUUID(), id: activated.rule.id, baseVersion: 2 },
          itemsAtDisable,
          NOW + 7000,
        ),
      expectCorrectionError(409, 'Rule changed'),
    )
  } finally {
    db.close()
  }
})

it('remove hides rules from list and view while keeping effects accessible', () => {
  const { db, rules } = openMemoryDb()
  try {
    const r1Items = makeBaseItems(PROJECT_A, 'r1')
    const dry1 = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'r1-1' },
      r1Items,
      NOW,
    )
    const act1 = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'r1-1',
        description: 'Delete from active',
        proof: dry1.proof,
        acknowledged: ['r1-1'],
      },
      r1Items,
      NOW,
    )

    const removeReq1 = randomUUID()
    const removed1 = rules.remove(
      OWNER_A,
      { requestId: removeReq1, id: act1.rule.id, baseVersion: 1 },
      [...r1Items, makeItem('r1-unread', { state: 'pending_me', facts: MATCH_FACTS })],
      NOW + 1000,
    )
    assert.equal(removed1.status, 'disabled')
    assert.equal(removed1.version, 2)
    assert.equal(removed1.updatedAt, NOW + 1000)
    assert.equal(removed1.effects, 2)

    assert.deepEqual(rules.list(OWNER_A), [])
    assert.equal(rules.view(OWNER_A, act1.rule.id), undefined)
    assert.deepEqual(rules.effect(OWNER_A, 'r1-1'), {
      ruleId: act1.rule.id,
      ruleVersion: 1,
      description: 'Delete from active',
      reason: 'confirmed',
      at: NOW,
      itemVersion: 'v1',
    })
    assert.deepEqual(rules.effect(OWNER_A, 'r1-unread'), {
      ruleId: act1.rule.id,
      ruleVersion: 1,
      description: 'Delete from active',
      reason: 'new_item',
      at: NOW + 1000,
      itemVersion: 'v1',
    })
    assert.equal(rules.apply(OWNER_A, makeItem('r1-1'), NOW + 2000)?.ruleId, act1.rule.id)
    assert.equal(rules.apply(OWNER_A, makeItem('r1-post-delete'), NOW + 2000), undefined)

    assert.deepEqual(
      rules.remove(
        OWNER_A,
        { requestId: removeReq1, id: act1.rule.id, baseVersion: 1 },
        [],
        NOW,
      ),
      removed1,
    )
    assert.throws(
      () =>
        rules.remove(
          OWNER_A,
          { requestId: randomUUID(), id: act1.rule.id, baseVersion: 2 },
          r1Items,
          NOW + 2000,
        ),
      expectCorrectionError(404, 'Not found'),
    )

    const r2Items = makeBaseItems(PROJECT_A, 'r2')
    const dry2 = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'r2-1' },
      r2Items,
      NOW + 3000,
    )
    const act2 = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'r2-1',
        description: 'Delete from disabled',
        proof: dry2.proof,
        acknowledged: ['r2-1'],
      },
      r2Items,
      NOW + 3000,
    )
    rules.disable(
      OWNER_A,
      { requestId: randomUUID(), id: act2.rule.id, baseVersion: 1 },
      r2Items,
      NOW + 4000,
    )

    assert.throws(
      () =>
        rules.remove(
          OWNER_A,
          { requestId: randomUUID(), id: act2.rule.id, baseVersion: 1 },
          r2Items,
          NOW + 5000,
        ),
      expectCorrectionError(409, 'Rule changed'),
    )

    const removed2 = rules.remove(
      OWNER_A,
      { requestId: randomUUID(), id: act2.rule.id, baseVersion: 2 },
      [...r2Items, makeItem('r2-arrived-disabled', { facts: MATCH_FACTS })],
      NOW + 5000,
    )
    assert.equal(removed2.status, 'disabled')
    assert.equal(removed2.version, 3)
    assert.equal(removed2.effects, 1)
    assert.equal(rules.effect(OWNER_A, 'r2-arrived-disabled'), undefined)
    assert.equal(rules.effect(OWNER_A, 'r2-1')?.ruleId, act2.rule.id)
    assert.deepEqual(rules.list(OWNER_A), [])
    assert.equal(rules.view(OWNER_A, act2.rule.id), undefined)
  } finally {
    db.close()
  }
})

it('isolates owners and projects strictly', () => {
  const { db, rules } = openMemoryDb()
  try {
    const projAItems = makeBaseItems(PROJECT_A, 'pa')
    const dryA = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'pa-1' },
      projAItems,
      NOW,
    )
    const sharedReqId = randomUUID()
    const actA = rules.activate(
      OWNER_A,
      {
        requestId: sharedReqId,
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'pa-1',
        description: 'Owner A project A',
        proof: dryA.proof,
        acknowledged: ['pa-1'],
      },
      projAItems,
      NOW,
    )

    assert.deepEqual(rules.list(OWNER_B), [])
    assert.equal(rules.view(OWNER_B, actA.rule.id), undefined)
    assert.equal(rules.effect(OWNER_B, 'pa-1'), undefined)
    assert.equal(
      rules.apply(OWNER_B, makeItem('pa-new', { project: PROJECT_A }), NOW + 1000),
      undefined,
    )
    assert.throws(
      () =>
        rules.disable(
          OWNER_B,
          { requestId: randomUUID(), id: actA.rule.id, baseVersion: 1 },
          projAItems,
          NOW + 1000,
        ),
      expectCorrectionError(404, 'Not found'),
    )
    assert.throws(
      () =>
        rules.remove(
          OWNER_B,
          { requestId: randomUUID(), id: actA.rule.id, baseVersion: 1 },
          projAItems,
          NOW + 1000,
        ),
      expectCorrectionError(404, 'Not found'),
    )

    const dryB = rules.dryRun(
      OWNER_B,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'pa-1' },
      projAItems,
      NOW + 50_000,
    )
    const actB = rules.activate(
      OWNER_B,
      {
        requestId: sharedReqId,
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'pa-1',
        description: 'Owner B same requestId',
        proof: dryB.proof,
        acknowledged: ['pa-1'],
      },
      projAItems,
      NOW + 50_000,
    )
    assert.notEqual(actB.rule.id, actA.rule.id)

    assert.equal(
      rules.apply(OWNER_A, makeItem('pb-new', { project: PROJECT_B }), NOW + 1000),
      undefined,
    )

    const projBItems = makeBaseItems(PROJECT_B, 'pb')
    const dryOwnerAProjB = rules.dryRun(
      OWNER_A,
      PROJECT_B,
      { predicate: MATCH_PREDICATE, origin: 'pb-1' },
      projBItems,
      NOW + 1000,
    )
    const actOwnerAProjB = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_B,
        predicate: MATCH_PREDICATE,
        origin: 'pb-1',
        description: 'Owner A project B unaffected by Owner B clock',
        proof: dryOwnerAProjB.proof,
        acknowledged: ['pb-1'],
      },
      projBItems,
      NOW + 1000,
    )
    assert.equal(actOwnerAProjB.rule.project, PROJECT_B)
  } finally {
    db.close()
  }
})

it('rejects mutating requests when host clock precedes the latest rule change (409)', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items = makeBaseItems()
    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW + 10_000,
    )
    const activated = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Clock guard baseline',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      items,
      NOW + 10_000,
    )

    const earlierDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW + 9_999,
    )
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Clock went backward',
            proof: earlierDry.proof,
            acknowledged: ['item-1'],
          },
          items,
          NOW + 9_999,
        ),
      expectCorrectionError(409, 'Host clock precedes the latest rule change'),
    )
    assert.throws(
      () =>
        rules.disable(
          OWNER_A,
          { requestId: randomUUID(), id: activated.rule.id, baseVersion: 1 },
          items,
          NOW + 9_999,
        ),
      expectCorrectionError(409, 'Host clock precedes the latest rule change'),
    )
    assert.throws(
      () =>
        rules.remove(
          OWNER_A,
          { requestId: randomUUID(), id: activated.rule.id, baseVersion: 1 },
          items,
          NOW + 9_999,
        ),
      expectCorrectionError(409, 'Host clock precedes the latest rule change'),
    )

    const disabled = rules.disable(
      OWNER_A,
      { requestId: randomUUID(), id: activated.rule.id, baseVersion: 1 },
      items,
      NOW + 10_000,
    )
    assert.equal(disabled.version, 2)

    const removed = rules.remove(
      OWNER_A,
      { requestId: randomUUID(), id: activated.rule.id, baseVersion: 2 },
      items,
      NOW + 20_000,
    )
    assert.equal(removed.version, 3)

    const beforeDeleteDry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW + 19_999,
    )
    assert.throws(
      () =>
        rules.activate(
          OWNER_A,
          {
            requestId: randomUUID(),
            project: PROJECT_A,
            predicate: MATCH_PREDICATE,
            origin: 'item-1',
            description: 'Clock before deleted rule update',
            proof: beforeDeleteDry.proof,
            acknowledged: ['item-1'],
          },
          items,
          NOW + 19_999,
        ),
      expectCorrectionError(409, 'Host clock precedes the latest rule change'),
    )
  } finally {
    db.close()
  }
})

it('preserves rules, baselines, and effects across closing and reopening a file database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ignore-rules-test-'))
  const dbPath = join(dir, 'ledger.sqlite')
  let activeDb: DatabaseSync | undefined

  try {
    let ruleId = ''
    const items = makeBaseItems()

    activeDb = new DatabaseSync(dbPath)
    activeDb.exec('PRAGMA foreign_keys = ON')
    activeDb.exec(ignoreRuleMigration.sql)
    const rules1 = new IgnoreRules(activeDb)
    const dry = rules1.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW,
    )
    const activated = rules1.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Persisted rule',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      items,
      NOW,
    )
    ruleId = activated.rule.id
    activeDb.close()
    activeDb = undefined

    activeDb = new DatabaseSync(dbPath)
    activeDb.exec('PRAGMA foreign_keys = ON')
    const rules2 = new IgnoreRules(activeDb)
    assert.deepEqual(rules2.effect(OWNER_A, 'item-1'), {
      ruleId,
      ruleVersion: 1,
      description: 'Persisted rule',
      reason: 'confirmed',
      at: NOW,
      itemVersion: 'v1',
    })
    assert.equal(rules2.list(OWNER_A).length, 1)
    assert.equal(
      rules2.apply(
        OWNER_A,
        makeItem('item-2', { version: 'v2', facts: MATCH_FACTS }),
        NOW + 2000,
      ),
      undefined,
    )
    const afterRestart = rules2.apply(
      OWNER_A,
      makeItem('item-after-restart', { version: 'v4', facts: MATCH_FACTS }),
      NOW + 2000,
    )
    assert.deepEqual(afterRestart, {
      ruleId,
      ruleVersion: 1,
      description: 'Persisted rule',
      reason: 'new_item',
      at: NOW + 2000,
      itemVersion: 'v4',
    })
    activeDb.close()
    activeDb = undefined

    activeDb = new DatabaseSync(dbPath)
    activeDb.exec('PRAGMA foreign_keys = ON')
    const rules3 = new IgnoreRules(activeDb)
    assert.deepEqual(rules3.effect(OWNER_A, 'item-after-restart'), {
      ruleId,
      ruleVersion: 1,
      description: 'Persisted rule',
      reason: 'new_item',
      at: NOW + 2000,
      itemVersion: 'v4',
    })
    assert.equal(rules3.view(OWNER_A, ruleId)?.effects, 2)
    activeDb.close()
    activeDb = undefined
  } finally {
    if (activeDb !== undefined) {
      activeDb.close()
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

it('nests SAVEPOINT ignore_rules safely inside a caller BEGIN IMMEDIATE transaction', () => {
  const { db, rules } = openMemoryDb()
  try {
    const items = makeBaseItems()
    const dry = rules.dryRun(
      OWNER_A,
      PROJECT_A,
      { predicate: MATCH_PREDICATE, origin: 'item-1' },
      items,
      NOW,
    )

    db.exec('BEGIN IMMEDIATE')
    const activated = rules.activate(
      OWNER_A,
      {
        requestId: randomUUID(),
        project: PROJECT_A,
        predicate: MATCH_PREDICATE,
        origin: 'item-1',
        description: 'Nested savepoint rule',
        proof: dry.proof,
        acknowledged: ['item-1'],
      },
      items,
      NOW,
    )
    assert.throws(
      () =>
        rules.disable(
          OWNER_A,
          { requestId: randomUUID(), id: activated.rule.id, baseVersion: 99 },
          items,
          NOW + 1000,
        ),
      expectCorrectionError(409, 'Rule changed'),
    )
    db.exec('COMMIT')

    assert.equal(rules.view(OWNER_A, activated.rule.id)?.status, 'active')

    db.exec('BEGIN IMMEDIATE')
    const disabled = rules.disable(
      OWNER_A,
      { requestId: randomUUID(), id: activated.rule.id, baseVersion: 1 },
      items,
      NOW + 2000,
    )
    assert.equal(disabled.status, 'disabled')
    db.exec('ROLLBACK')

    const afterRollback = rules.view(OWNER_A, activated.rule.id)
    assert.ok(afterRollback !== undefined)
    assert.equal(afterRollback.status, 'active')
    assert.equal(afterRollback.version, 1)
  } finally {
    db.close()
  }
})
