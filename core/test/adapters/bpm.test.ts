import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BpmAdapter,
  bpmCapabilityName,
  bpmEntityType,
  bpmReadScope,
  bpmRoute,
} from '../../adapters/bpm.ts'
import { assertReadOnly, type Result, type Runner } from '../../adapters/commands.ts'
import { bpmTicketKey } from '../../adapters/keys.ts'
import { Capabilities } from '../../capabilities.ts'
import { VirtualClock } from '../../clock.ts'
import { observationErrorSchema, observationSchema, type Observation, type ObservationError } from '../../domain.ts'
import { entityLookupRouteSchema } from '../../ports.ts'
import { Store } from '../../storage/store.ts'

const NOW = '2026-12-04T08:00:00.000Z'
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const SECRET = 'TOP_SECRET_RAW_CLI_DIAGNOSTIC'

interface RecordedCall {
  command: string
  args: string[]
}

function okEnvelope(data: unknown): Result {
  return { exitCode: 0, stdout: JSON.stringify({ status: 'success', data }), stderr: '' }
}

function makeRunner(handler: (command: string, args: readonly string[]) => Promise<Result> | Result): {
  calls: RecordedCall[]
  run: Runner
} {
  const calls: RecordedCall[] = []
  const run: Runner = async (command, args) => {
    assertReadOnly(command, args)
    calls.push({ command, args: [...args] })
    return await handler(command, args)
  }
  return { calls, run }
}

async function expectObservationError<K extends ObservationError['kind']>(
  action: () => Promise<unknown>,
  kind: K,
  secret?: string,
): Promise<Extract<ObservationError, { kind: K }>> {
  let caught: unknown
  let threw = false
  try {
    await action()
  } catch (err) {
    threw = true
    caught = err
  }
  assert.equal(threw, true, `Expected rejection with kind ${kind}`)
  const parsed = observationErrorSchema.parse(caught)
  assert.equal(parsed.kind, kind)
  if (secret !== undefined) {
    assert.equal(JSON.stringify(caught).includes(secret), false, 'Raw CLI output leaked into error')
  }
  return parsed as Extract<ObservationError, { kind: K }>
}

describe('BpmAdapter', () => {
  it('exposes canonical descriptor, lookupRoutes, and integrates with Capabilities routing', async () => {
    const clock = new VirtualClock(NOW)
    const { calls, run } = makeRunner(() =>
      okEnvelope({
        id: '90801',
        title: 'Production access',
        status: '审批中',
        current_approvers: ['alice'],
        created_at: '2026-12-04T07:00:00Z',
      }),
    )
    const adapter = new BpmAdapter({ selfIds: ['alice'] }, clock, run)

    assert.equal(bpmCapabilityName, 'bpm')
    assert.equal(bpmEntityType, 'bpm.ticket')
    assert.deepEqual(bpmRoute, { platform: 'bytedance', tenant: 'bpm' })
    assert.equal(adapter.descriptor.name, 'bpm')
    assert.deepEqual(adapter.descriptor.entityTypes, ['bpm.ticket'])
    assert.deepEqual(adapter.descriptor.queries, [
      {
        name: 'actionable',
        intervalSec: 900,
        freshness: { maxAgeSec: 900, swrSec: 450, sieSec: 86_400 },
      },
    ])

    const routes = entityLookupRouteSchema.array().parse(adapter.descriptor.lookupRoutes)
    assert.deepEqual(
      routes.map(route => route.nativeIdPrefix),
      ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
    )
    assert.ok(routes.every(route => route.platform === 'bytedance' && route.tenant === 'bpm' && route.entityType === 'bpm.ticket'))

    const store = new Store(':memory:')
    const caps = new Capabilities([adapter], clock, store, () => {})
    try {
      const entity = await caps.entity(bpmTicketKey('90801'))
      assert.equal(entity?.entityKey, 'ref:bytedance/bpm/entity/90801')
      assert.equal(entity?.entityType, 'bpm.ticket')
      assert.equal(entity?.freshness, 'FRESH')
      assert.equal(calls.length, 1)
    } finally {
      await caps.stop()
      store.close()
    }

    assert.throws(() => new BpmAdapter({ selfIds: ['   '] }, clock, run))
    assert.throws(() => new BpmAdapter({ selfIds: ['alice'], extra: true } as unknown as { selfIds: string[] }, clock, run))
  })

  it('discovers multiple pages using allowlisted bpmList commands, deduplicates by entityKey, and strips unknown fields', async () => {
    const clock = new VirtualClock(NOW)
    const { calls, run } = makeRunner((_command, args) => {
      const page = args[args.indexOf('--page') + 1]
      if (page === '1') {
        return okEnvelope({
          page: 1,
          has_more: true,
          items: [
            {
              id: '101',
              title: 'First ticket',
              status: '审批中',
              current_approvers: ['u_me'],
              requester: 'bob',
              created_at: '2026-12-03T08:00:00+08:00',
              updated_at: '2026-12-04T06:00:00Z',
              url: 'https://bpm.bytedance.net/record/101',
              form_data: 'DO_NOT_PROJECT',
            },
            {
              ticket_id: 102,
              title: 'Duplicate kept from page 1',
              status: '待审批',
              approvers: [{ username: 'carol' }],
            },
          ],
        })
      }
      return okEnvelope({
        page: 2,
        has_more: false,
        tickets: [
          {
            id: '102',
            title: 'Duplicate ignored from page 2',
            status: '待审批',
            approvers: ['u_me'],
          },
          {
            id: '103',
            title: 'Third ticket',
            status: '已通过',
            current_approvers: ['u_me'],
          },
        ],
      })
    })

    const adapter = new BpmAdapter({ selfIds: ['u_me'] }, clock, run)
    const items = await adapter.discover('actionable')

    assert.deepEqual(calls, [
      {
        command: 'bytedcli',
        args: ['--json', 'bpm', 'ticket', 'list', '--my-actionable', '--page', '1', '--page-size', '50', '--max-pages', '1', '--limit', '50'],
      },
      {
        command: 'bytedcli',
        args: ['--json', 'bpm', 'ticket', 'list', '--my-actionable', '--page', '2', '--page-size', '50', '--max-pages', '1', '--limit', '50'],
      },
    ])
    assert.deepEqual(
      items.map(item => item.entityKey),
      [bpmTicketKey('101'), bpmTicketKey('102'), bpmTicketKey('103')],
    )
    for (const item of items) {
      observationSchema.parse(item)
    }
    assert.equal(items[0]?.fields.title, 'First ticket')
    assert.equal(items[0]?.fields.createdAt, '2026-12-03T00:00:00.000Z')
    assert.equal(items[0]?.fields.requester, 'bob')
    assert.equal(items[0]?.fields.url, 'https://bpm.bytedance.net/record/101')
    assert.equal(JSON.stringify(items[0]).includes('DO_NOT_PROJECT'), false)
    assert.equal(items[1]?.fields.title, 'Duplicate kept from page 1')
    assert.equal(items[1]?.fields.waitingOn, 'other')
    assert.equal(items[2]?.fields.lifecycle, 'terminal')
    assert.equal(items[2]?.fields.waitingOn, 'nobody')
  })

  it('rejects stalled pagination, page counts above 50, malformed page envelopes, and unknown queries', async () => {
    const clock = new VirtualClock(NOW)

    const stalled = makeRunner((_command, args) => {
      const page = args[args.indexOf('--page') + 1]
      return okEnvelope({ page: 1, has_more: page === '1' || page === '2', items: [] })
    })
    const stalledAdapter = new BpmAdapter({ selfIds: ['alice'] }, clock, stalled.run)
    await expectObservationError(() => stalledAdapter.discover('actionable'), 'unavailable')
    assert.equal(stalled.calls.length, 2)

    const runaway = makeRunner((_command, args) => {
      const page = Number(args[args.indexOf('--page') + 1])
      return okEnvelope({ page, has_more: true, items: [] })
    })
    const runawayAdapter = new BpmAdapter({ selfIds: ['alice'] }, clock, runaway.run)
    await expectObservationError(() => runawayAdapter.discover('actionable'), 'unavailable')
    assert.equal(runaway.calls.length, 50)

    const exactCap = makeRunner((_command, args) => {
      const page = Number(args[args.indexOf('--page') + 1])
      return okEnvelope({ page, has_more: page < 50, items: [] })
    })
    const exactCapAdapter = new BpmAdapter({ selfIds: ['alice'] }, clock, exactCap.run)
    assert.deepEqual(await exactCapAdapter.discover('actionable'), [])
    assert.equal(exactCap.calls.length, 50)

    const invalidPages = [
      { page: 1, has_more: false },
      { page: 1, has_more: false, items: [], tickets: [] },
      {
        page: 1,
        has_more: false,
        items: Array.from({ length: 51 }, (_, index) => ({
          id: String(index + 1),
          title: 'Overflow',
          status: 'pending',
        })),
      },
    ]
    for (const payload of invalidPages) {
      const { run } = makeRunner(() => okEnvelope(payload))
      await expectObservationError(() => new BpmAdapter({ selfIds: ['alice'] }, clock, run).discover('actionable'), 'unavailable')
    }

    const unknown = makeRunner(() => okEnvelope({ page: 1, has_more: false, items: [] }))
    await expectObservationError(() => new BpmAdapter({ selfIds: ['alice'] }, clock, unknown.run).discover('unknown'), 'not_found')
    assert.equal(unknown.calls.length, 0)
  })

  it('computes active normal, urgent (<=4h and overdue), and terminal freshness windows on single get', async () => {
    const nowMs = Date.parse(NOW)
    const clock = new VirtualClock(NOW)
    let nextPayload: unknown = {}
    const { calls, run } = makeRunner(() => okEnvelope(nextPayload))
    const adapter = new BpmAdapter({ selfIds: ['alice'] }, clock, run)
    const key = bpmTicketKey('555123')

    nextPayload = { id: '555123', title: 'Normal no due', status: '审批中', current_approvers: ['alice'] }
    const normal = observationSchema.parse(await adapter.get(key))
    assert.deepEqual(normal.freshness, { maxAgeSec: 900, swrSec: 450, sieSec: 86_400 })
    assert.deepEqual(calls[0], {
      command: 'bytedcli',
      args: ['--json', 'bpm', 'ticket', 'get', '--ticket-id', '555123'],
    })

    nextPayload = {
      ticket: {
        ticket_id: 555123,
        title: 'Just outside 4h',
        status: 'pending',
        due_at: new Date(nowMs + 4 * HOUR_MS + 1).toISOString(),
      },
    }
    assert.deepEqual((await adapter.get(key)).freshness, { maxAgeSec: 900, swrSec: 450, sieSec: 86_400 })

    nextPayload = {
      id: '555123',
      title: 'Exactly 4h boundary',
      status: 'pending',
      due_at: new Date(nowMs + 4 * HOUR_MS).toISOString(),
    }
    assert.deepEqual((await adapter.get(key)).freshness, { maxAgeSec: 300, swrSec: 150, sieSec: 86_400 })

    nextPayload = {
      id: '555123',
      title: 'Already overdue',
      status: 'in_progress',
      due_at: new Date(nowMs - HOUR_MS).toISOString(),
    }
    assert.deepEqual((await adapter.get(key)).freshness, { maxAgeSec: 300, swrSec: 150, sieSec: 86_400 })

    const terminalStatuses = [
      '已通过',
      '已拒绝',
      '已撤回',
      '已完成',
      '已取消',
      'approved',
      'APPROVED',
      'rejected',
      'withdrawn',
      'canceled',
      'cancelled',
      'completed',
      'done',
      'closed',
    ]
    for (const status of terminalStatuses) {
      nextPayload = {
        id: '555123',
        title: `Terminal ${status}`,
        status,
        current_approvers: ['alice'],
        due_at: new Date(nowMs + HOUR_MS).toISOString(),
      }
      const obs = await adapter.get(key)
      assert.equal(obs.fields.lifecycle, 'terminal', `Expected terminal for status ${status}`)
      assert.equal(obs.fields.waitingOn, 'nobody')
      assert.deepEqual(obs.freshness, { maxAgeSec: 604_800, swrSec: 302_400, sieSec: 86_400 })
    }
  })

  it('classifies waitingOn with case-sensitive exact matching on trimmed selfIds', async () => {
    const clock = new VirtualClock(NOW)
    let payload: unknown = {}
    const { run } = makeRunner(() => okEnvelope(payload))
    const adapter = new BpmAdapter(
      { selfIds: ['  u_100  ', 'Alice', 'alice@bytedance.com', 'ou_self'] },
      clock,
      run,
    )
    const key = bpmTicketKey('7001')

    const cases: Array<{ label: string, ticket: Record<string, unknown>, expected: 'me' | 'other' | 'nobody' }> = [
      {
        label: 'trimmed string id match',
        ticket: { current_approvers: ['  u_100 '] },
        expected: 'me',
      },
      {
        label: 'object user_id match',
        ticket: { approvers: [{ user_id: 'bob' }, { user_id: 'u_100' }] },
        expected: 'me',
      },
      {
        label: 'object username exact case match',
        ticket: { current_approvers: [{ username: 'Alice' }] },
        expected: 'me',
      },
      {
        label: 'object email match',
        ticket: { current_approvers: [{ email: '  alice@bytedance.com ' }] },
        expected: 'me',
      },
      {
        label: 'object open_id match',
        ticket: { current_approvers: [{ open_id: 'ou_self' }] },
        expected: 'me',
      },
      {
        label: 'case mismatch does not match self',
        ticket: { current_approvers: ['alice', { username: 'ALICE' }, { email: 'Alice@bytedance.com' }] },
        expected: 'other',
      },
      {
        label: 'empty current_approvers overrides historical approvers',
        ticket: { current_approvers: [], approvers: ['u_100'] },
        expected: 'nobody',
      },
      {
        label: 'missing approvers yields nobody',
        ticket: {},
        expected: 'nobody',
      },
    ]

    for (const testCase of cases) {
      payload = { id: '7001', title: testCase.label, status: '审批中', ...testCase.ticket }
      const obs = await adapter.get(key)
      assert.equal(obs.fields.waitingOn, testCase.expected, testCase.label)
    }
  })

  it('preserves old 2024 tickets with staleOver90Days: true and enforces the 90-day boundary', async () => {
    const nowMs = Date.parse(NOW)
    const clock = new VirtualClock(NOW)
    const oldTicket = {
      id: '2024001',
      title: 'Legacy 2024 permission request',
      status: '审批中',
      current_approvers: ['alice'],
      created_at: '2024-05-12T10:30:00+08:00',
      updated_at: '2024-05-12T10:30:00+08:00',
    }
    const { run } = makeRunner((_command, args) => {
      if (args.includes('list')) {
        return okEnvelope({
          page: 1,
          has_more: false,
          items: [
            oldTicket,
            {
              id: '2026001',
              title: 'Exactly 90 days old',
              status: '审批中',
              created_at: new Date(nowMs - 90 * DAY_MS).toISOString(),
            },
            {
              id: '2026002',
              title: '90 days + 1ms old',
              status: '审批中',
              created_at: new Date(nowMs - 90 * DAY_MS - 1).toISOString(),
            },
            {
              id: '2026003',
              title: 'No created_at',
              status: '审批中',
            },
          ],
        })
      }
      return okEnvelope(oldTicket)
    })

    const adapter = new BpmAdapter({ selfIds: ['alice'] }, clock, run)
    const discovered = await adapter.discover('actionable')
    assert.equal(discovered.length, 4)
    assert.equal(discovered[0]?.entityKey, bpmTicketKey('2024001'))
    assert.equal(discovered[0]?.fields.staleOver90Days, true)
    assert.equal(discovered[1]?.fields.staleOver90Days, false)
    assert.equal(discovered[2]?.fields.staleOver90Days, true)
    assert.equal(discovered[3]?.fields.staleOver90Days, false)
    assert.equal(discovered[3]?.fields.createdAt, null)

    const fetched = await adapter.get(bpmTicketKey('2024001'))
    assert.equal(fetched.fields.staleOver90Days, true)
    assert.equal(fetched.fields.lifecycle, 'active')
    assert.equal(fetched.fields.waitingOn, 'me')
  })

  it('rejects malformed keys, mismatched returned ticket IDs, and invalid ticket records', async () => {
    const clock = new VirtualClock(NOW)
    let payload: unknown = { id: '999', title: 'Wrong ticket', status: 'pending' }
    const { calls, run } = makeRunner(() => okEnvelope(payload))
    const adapter = new BpmAdapter({ selfIds: ['alice'] }, clock, run)

    const invalidKeys = [
      '',
      '123',
      'ref:bytedance/oncall/entity/123',
      'ref:bytedance/bpm/conversation/123',
      'ref:bytedance/bpm/entity/0123',
      'ref:bytedance/bpm/entity/abc',
      'ref:bytedance/bpm/entity/%31%32%33',
    ]
    for (const badKey of invalidKeys) {
      await expectObservationError(() => adapter.get(badKey), 'not_found')
    }
    assert.equal(calls.length, 0)

    await expectObservationError(() => adapter.get(bpmTicketKey('123')), 'not_found')
    assert.equal(calls.length, 1)

    const malformedTickets: unknown[] = [
      { id: '123', ticket_id: '456', title: 'Conflicting IDs', status: 'pending' },
      { id: 9007199254740992, title: 'Unsafe integer ID', status: 'pending' },
      { id: '123', title: 'Missing offset', status: 'pending', created_at: '2026-12-04T08:00:00' },
      { id: '123', title: 'Bad URL', status: 'pending', url: 'javascript:alert(1)' },
      { id: '123', title: 'Empty approver object', status: 'pending', approvers: [{}] },
      { id: '123', ticket: { id: '123', title: 'Ambiguous wrapper', status: 'pending' } },
    ]
    for (const badRecord of malformedTickets) {
      payload = badRecord
      await expectObservationError(() => adapter.get(bpmTicketKey('123')), 'unavailable')
    }
  })

  it('classifies all four ObservationError kinds without leaking raw CLI stdout or stderr', async () => {
    const clock = new VirtualClock(NOW)
    const key = bpmTicketKey('888')

    const runOne = (result: Result | (() => Promise<Result>)) =>
      new BpmAdapter(
        { selfIds: ['alice'] },
        clock,
        makeRunner(() => (typeof result === 'function' ? result() : result)).run,
      ).get(key)

    await expectObservationError(
      () => runOne({ exitCode: 124, stdout: SECRET, stderr: SECRET }),
      'timeout',
      SECRET,
    )
    await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: JSON.stringify({ status: 'error', error: { status_code: 408, message: SECRET } }),
          stderr: '',
        }),
      'timeout',
      SECRET,
    )
    await expectObservationError(
      () =>
        runOne({
          exitCode: 0,
          stdout: JSON.stringify({ status: 'error', error: { status_code: 504, message: SECRET } }),
          stderr: '',
        }),
      'timeout',
      SECRET,
    )

    await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: JSON.stringify({ status: 'error', error: { status_code: 404, message: SECRET } }),
          stderr: '',
        }),
      'not_found',
      SECRET,
    )
    await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: JSON.stringify({ status: 'error', error: { code: 'NOT_FOUND', message: SECRET } }),
          stderr: '',
        }),
      'not_found',
      SECRET,
    )

    const defaultScope = await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: JSON.stringify({ status: 'error', error: { status_code: 401, message: SECRET } }),
          stderr: '',
        }),
      'auth_missing_scope',
      SECRET,
    )
    assert.equal(defaultScope.scope, bpmReadScope)

    const explicitScope = await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: '',
          stderr: JSON.stringify({
            status: 'error',
            error: { status_code: 403, missing_scopes: ['bpm:approval:read'], message: SECRET },
          }),
        }),
      'auth_missing_scope',
      SECRET,
    )
    assert.equal(explicitScope.scope, 'bpm:approval:read')

    const codeScope = await expectObservationError(
      () =>
        runOne({
          exitCode: 1,
          stdout: JSON.stringify({
            status: 'error',
            error: { code: 'missing_scope', scope: `bad scope ${SECRET}`, message: SECRET },
          }),
          stderr: '',
        }),
      'auth_missing_scope',
      SECRET,
    )
    assert.equal(codeScope.scope, bpmReadScope)

    await expectObservationError(
      () => runOne({ exitCode: 0, stdout: `{not-json ${SECRET}`, stderr: '' }),
      'unavailable',
      SECRET,
    )
    await expectObservationError(
      () => runOne({ exitCode: 0, stdout: JSON.stringify({ status: 'ok', data: { note: SECRET } }), stderr: '' }),
      'unavailable',
      SECRET,
    )
    await expectObservationError(
      () => runOne({ exitCode: 125, stdout: '', stderr: `CLI response too large ${SECRET}` }),
      'unavailable',
      SECRET,
    )
    await expectObservationError(
      () => runOne({ exitCode: 0, stdout: 'x'.repeat(8 * 1024 * 1024 + 1), stderr: '' }),
      'unavailable',
      SECRET,
    )
    await expectObservationError(
      () => runOne(async () => { throw new Error(SECRET) }),
      'unavailable',
      SECRET,
    )
  })

  it('maps observations to ResponsibilityFact across all phases and rejects invalid observations', async () => {
    const clock = new VirtualClock(NOW)
    let payload: Record<string, unknown> = {}
    const { run } = makeRunner(() => okEnvelope(payload))
    const adapter = new BpmAdapter({ selfIds: ['alice'] }, clock, run)
    const key = bpmTicketKey('4242')

    payload = {
      id: '4242',
      title: 'Pending me',
      status: '审批中',
      current_approvers: ['alice'],
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-04T07:30:00Z',
    }
    const pendingMe = adapter.responsibility(await adapter.get(key))
    assert.deepEqual(pendingMe, {
      phase: 'pending_me',
      revision: Date.parse('2026-12-04T07:30:00.000Z'),
      policy: 'bpm-ticket-v1',
      conclusion: 'BPM #4242 · 待我审批',
      conclusionEn: 'BPM #4242 · My approval is due',
      category: 'approval',
    })

    payload = {
      id: '4242',
      title: 'Waiting other',
      status: '审批中',
      current_approvers: ['bob'],
      created_at: '2026-12-01T00:00:00Z',
    }
    const waitingOther = adapter.responsibility(await adapter.get(key))
    assert.equal(waitingOther?.phase, 'waiting_other')
    assert.equal(waitingOther?.revision, Date.parse('2026-12-01T00:00:00.000Z'))

    payload = { id: '4242', title: 'Released', status: '审批中', current_approvers: [] }
    const released = adapter.responsibility(await adapter.get(key))
    assert.equal(released?.phase, 'released')
    assert.equal(released?.revision, Date.parse(NOW))

    payload = { id: '4242', title: 'Done', status: '已通过', updated_at: '2026-12-04T08:00:00Z' }
    const done = adapter.responsibility(await adapter.get(key))
    assert.deepEqual(done, {
      phase: 'done',
      revision: Date.parse('2026-12-04T08:00:00.000Z'),
      policy: 'bpm-ticket-v1',
      conclusion: 'BPM #4242 · 已通过',
      conclusionEn: 'BPM #4242 · Approved',
      resolutionScope: 'final-instance',
      category: 'approval',
    })

    const errorObs: Observation = {
      entityKey: key,
      entityType: bpmEntityType,
      status: 'error',
      observedAt: NOW,
      source: { capability: bpmCapabilityName, command: 'bytedcli', args: [] },
      freshness: { maxAgeSec: 900, swrSec: 450, sieSec: 86_400 },
      fields: {},
      error: { kind: 'timeout', message: 'BPM request timed out' },
    }
    assert.equal(adapter.responsibility(errorObs), null)

    const validObs = await adapter.get(key)
    if (validObs.status !== 'ok') assert.fail('Expected ok observation')
    assert.equal(adapter.responsibility({ ...validObs, entityType: 'other.type' }), null)
    assert.equal(
      adapter.responsibility({ ...validObs, fields: { ...validObs.fields, updatedAt: 'not-a-timestamp' } }),
      null,
    )
  })
})
