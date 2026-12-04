import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { commandFor, type Result, type Runner } from '../../adapters/commands.ts'
import { oncallFlowKey, parseOncallFlowKey } from '../../adapters/keys.ts'
import {
  OncallAdapter,
  oncallCapabilityName,
  oncallEntityType,
  oncallIntervalSec,
  oncallReadScope,
  oncallRoute,
  oncallSieSec,
  oncallTimeoutMs,
} from '../../adapters/oncall.ts'
import { VirtualClock } from '../../clock.ts'
import { observationErrorSchema, observationSchema, type ObservationError } from '../../domain.ts'

const NOW_ISO = '2026-12-04T08:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

function okJson(payload: unknown): Result {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '' }
}

function makeClock(iso: string = NOW_ISO): VirtualClock {
  return new VirtualClock(iso)
}

async function expectObservationError(
  promise: Promise<unknown>,
  expectedKind: ObservationError['kind'],
  forbiddenFragments: readonly string[] = [],
): Promise<ObservationError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.notEqual(caught, undefined, `Expected rejection with ${expectedKind}`)
  const parsed = observationErrorSchema.parse(caught)
  assert.equal(parsed.kind, expectedKind)
  const serialized = JSON.stringify(parsed)
  for (const fragment of forbiddenFragments) {
    assert.ok(!serialized.includes(fragment), `Error leaked raw fragment: ${fragment}`)
  }
  return parsed
}

describe('OncallAdapter', () => {
  it('exposes canonical constants, 90s default timeout, and base intervals', () => {
    assert.equal(oncallCapabilityName, 'oncall')
    assert.equal(oncallEntityType, 'oncall.flow')
    assert.deepEqual(oncallRoute, { platform: 'bytedance', tenant: 'oncall' })
    assert.equal(oncallTimeoutMs, 90_000)
    assert.deepEqual(oncallIntervalSec, { onCall: 600, offDuty: 3_600 })
    assert.equal(oncallReadScope, 'oncall:flow:read')

    const onCallAdapter = new OncallAdapter({ onCall: true, clock: makeClock() })
    assert.equal(onCallAdapter.currentIntervalSec(), 600)
    assert.equal(onCallAdapter.descriptor.name, 'oncall')
    assert.deepEqual(onCallAdapter.descriptor.entityTypes, ['oncall.flow'])
    assert.equal(onCallAdapter.descriptor.queries[0]?.name, 'flows')
    assert.equal(onCallAdapter.descriptor.queries[0]?.intervalSec, 600)

    const offDutyAdapter = new OncallAdapter({ onCall: false, clock: makeClock() })
    assert.equal(offDutyAdapter.currentIntervalSec(), 3_600)
    assert.equal(offDutyAdapter.descriptor.queries[0]?.intervalSec, 3_600)

    const defaultAdapter = new OncallAdapter({ clock: makeClock() })
    assert.equal(defaultAdapter.currentIntervalSec(), 3_600)
  })

  it('validates constructor options at the boundary', () => {
    assert.throws(() => new OncallAdapter({ maxPages: 0 }), RangeError)
    assert.throws(() => new OncallAdapter({ maxPages: 1.5 }), RangeError)
    assert.throws(() => new OncallAdapter({ onCall: false, maxBackoffSec: 1_800 }), RangeError)
    assert.throws(() => new OncallAdapter({ onCall: true, maxBackoffSec: 300 }), RangeError)
    assert.throws(() => new OncallAdapter({ staleAfterDays: 0 }), RangeError)
    assert.throws(() => new OncallAdapter({ staleAfterDays: Number.NaN }), RangeError)
  })

  it('discovers multi-page flows using pagination + items and exact allowlisted argv', async () => {
    const calls: Array<{ command: string, args: readonly string[] }> = []
    const runner: Runner = async (command, args) => {
      calls.push({ command, args })
      if (args[args.indexOf('--page') + 1] === '1') {
        return okJson({
          status: 'success',
          data: {
            items: [
              { id: '101', status: 'processing', severity: 'P0', updated_at: NOW_ISO, title: 'DB alert' },
              { id: 102, status: 'open', priority: 'P2', updated_at: NOW_ISO },
            ],
            pagination: { page: 1, has_more: true },
          },
        })
      }
      return okJson({
        status: 'success',
        data: {
          items: [
            { id: '102', status: 'open', priority: 'P2', updated_at: NOW_ISO },
            { id: '103', status: 'open', severity: 'P1', updated_at: NOW_ISO },
          ],
          pagination: { page: 2, has_more: false },
        },
      })
    }

    const adapter = new OncallAdapter({ runner, clock: makeClock() })
    const results = await adapter.discover('flows')
    observationSchema.array().parse(results)

    assert.deepEqual(
      calls.map(c => [c.command, [...c.args]]),
      [
        [commandFor('flows', { page: '1' }).command, commandFor('flows', { page: '1' }).args],
        [commandFor('flows', { page: '2' }).command, commandFor('flows', { page: '2' }).args],
      ],
    )
    assert.deepEqual(
      results.map(r => r.entityKey),
      [oncallFlowKey('101'), oncallFlowKey('102'), oncallFlowKey('103')],
    )
    assert.equal(results[0]?.fields.title, 'DB alert')
    assert.equal(results[0]?.fields.assignedToMe, true)
    assert.equal(results[0]?.source.capability, 'oncall')
  })

  it('discovers multi-page flows using page_info + flows and total count', async () => {
    const pagesFetched: string[] = []
    const page1Flows = Array.from({ length: 50 }, (_, index) => ({
      flow_id: String(1_000 + index),
      status: '处理中',
      severity: 'P2',
      updated_at: NOW_ISO,
    }))
    const runner: Runner = async (_command, args) => {
      const pageArg = args[args.indexOf('--page') + 1] ?? ''
      pagesFetched.push(pageArg)
      if (pageArg === '1') {
        return okJson({
          ok: true,
          data: {
            flows: page1Flows,
            page_info: { page: '1', total: 52 },
          },
        })
      }
      return okJson({
        ok: true,
        data: {
          flows: [
            { flow_id: '1050', status: 'open', severity: 'P3', updated_at: NOW_ISO },
            { flow_id: '1051', status: 'open', severity: 'low', updated_at: NOW_ISO },
          ],
          page_info: { page: '2', total: 52 },
        },
      })
    }

    const adapter = new OncallAdapter({ runner, clock: makeClock() })
    const results = await adapter.discover('flows')
    assert.deepEqual(pagesFetched, ['1', '2'])
    assert.equal(results.length, 52)
    assert.equal(results[51]?.entityKey, oncallFlowKey('1051'))
    assert.equal(results[51]?.fields.severity, 'P3')
  })

  it('supports root-level pagination fields and legitimate empty discovery', async () => {
    const emptyAdapter = new OncallAdapter({
      clock: makeClock(),
      runner: async () => okJson({ items: [], total: 0, page: 1, has_more: false }),
    })
    assert.deepEqual(await emptyAdapter.discover('flows'), [])

    const pagedAdapter = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const page = args[args.indexOf('--page') + 1]
        if (page === '1') {
          return okJson({
            items: [{ id: '201', status: 'open', severity: 'P2', updated_at: NOW_ISO }],
            page: 1,
            has_more: true,
          })
        }
        return okJson({
          items: [{ id: '202', status: 'open', severity: 'P2', updated_at: NOW_ISO }],
          page: 2,
          has_more: false,
        })
      },
    })
    const items = await pagedAdapter.discover('flows')
    assert.deepEqual(
      items.map(item => item.entityKey),
      [oncallFlowKey('201'), oncallFlowKey('202')],
    )
  })

  it('rejects non-advancing page numbers, repeated fingerprints, empty premature pages, and maxPages overflow', async () => {
    const nonAdvancing = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const page = args[args.indexOf('--page') + 1]
        return okJson({
          status: 'success',
          data: {
            items: [{ id: page === '1' ? '1' : '2', status: 'open', updated_at: NOW_ISO }],
            pagination: { page: 1, has_more: page === '1' },
          },
        })
      },
    })
    await expectObservationError(nonAdvancing.discover('flows'), 'unavailable')

    const repeatedWhileMore = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const page = Number(args[args.indexOf('--page') + 1])
        return okJson({
          status: 'success',
          data: {
            items: [{ id: '99', status: 'open', severity: 'P1', updated_at: NOW_ISO }],
            pagination: { page, has_more: true },
          },
        })
      },
    })
    await expectObservationError(repeatedWhileMore.discover('flows'), 'unavailable')

    const repeatedOnFinalPage = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const page = Number(args[args.indexOf('--page') + 1])
        return okJson({
          status: 'success',
          data: {
            items: [{ id: '99', status: 'open', severity: 'P1', updated_at: NOW_ISO }],
            page_info: { page, total: 100 },
          },
        })
      },
    })
    await expectObservationError(repeatedOnFinalPage.discover('flows'), 'unavailable')

    const emptyBeforeHasMoreEnd = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const page = Number(args[args.indexOf('--page') + 1])
        return okJson({
          items: page === 1 ? [{ id: '1', status: 'open', updated_at: NOW_ISO }] : [],
          pagination: { page, has_more: true },
        })
      },
    })
    await expectObservationError(emptyBeforeHasMoreEnd.discover('flows'), 'unavailable')

    const emptyBeforeTotal = new OncallAdapter({
      clock: makeClock(),
      runner: async () => okJson({ items: [], page_info: { page: 1, total: 5 } }),
    })
    await expectObservationError(emptyBeforeTotal.discover('flows'), 'unavailable')

    const overMaxPages = new OncallAdapter({
      clock: makeClock(),
      maxPages: 2,
      runner: async (_command, args) => {
        const page = Number(args[args.indexOf('--page') + 1])
        return okJson({
          items: [{ id: String(page), status: 'open', updated_at: NOW_ISO }],
          pagination: { page, has_more: true },
        })
      },
    })
    await expectObservationError(overMaxPages.discover('flows'), 'unavailable')
  })

  it('computes freshness windows for P0/P1, P2/P3/unknown, resolved, and closed flows', async () => {
    const cases: Array<{
      id: string
      rawStatus: string
      rawSeverity: unknown
      expectedStatus: string
      expectedLifecycle: string
      expectedSeverity: string
      maxAgeSec: number
    }> = [
      { id: '1', rawStatus: 'open', rawSeverity: 'P0', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P0', maxAgeSec: 300 },
      { id: '2', rawStatus: '处理中', rawSeverity: 'critical', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P0', maxAgeSec: 300 },
      { id: '3', rawStatus: 'open', rawSeverity: '紧急', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P0', maxAgeSec: 300 },
      { id: '4', rawStatus: 'open', rawSeverity: 'P1', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P1', maxAgeSec: 300 },
      { id: '5', rawStatus: 'open', rawSeverity: 'high', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P1', maxAgeSec: 300 },
      { id: '6', rawStatus: 'open', rawSeverity: 1, expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P1', maxAgeSec: 300 },
      { id: '7', rawStatus: 'open', rawSeverity: 'P2', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P2', maxAgeSec: 1_800 },
      { id: '8', rawStatus: 'open', rawSeverity: 'P3', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'P3', maxAgeSec: 1_800 },
      { id: '9', rawStatus: 'open', rawSeverity: 'P10', expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'unknown', maxAgeSec: 1_800 },
      { id: '10', rawStatus: 'open', rawSeverity: undefined, expectedStatus: 'active', expectedLifecycle: 'active', expectedSeverity: 'unknown', maxAgeSec: 1_800 },
      { id: '11', rawStatus: '已解决', rawSeverity: 'P0', expectedStatus: 'resolved', expectedLifecycle: 'terminal', expectedSeverity: 'P0', maxAgeSec: 86_400 },
      { id: '12', rawStatus: 'resolved', rawSeverity: 'P1', expectedStatus: 'resolved', expectedLifecycle: 'terminal', expectedSeverity: 'P1', maxAgeSec: 86_400 },
      { id: '13', rawStatus: 'Solved', rawSeverity: 'P2', expectedStatus: 'resolved', expectedLifecycle: 'terminal', expectedSeverity: 'P2', maxAgeSec: 86_400 },
      { id: '14', rawStatus: '已关闭', rawSeverity: 'P0', expectedStatus: 'closed', expectedLifecycle: 'terminal', expectedSeverity: 'P0', maxAgeSec: 604_800 },
      { id: '15', rawStatus: 'closed', rawSeverity: 'P2', expectedStatus: 'closed', expectedLifecycle: 'terminal', expectedSeverity: 'P2', maxAgeSec: 604_800 },
      { id: '16', rawStatus: 'canceled', rawSeverity: 'P2', expectedStatus: 'closed', expectedLifecycle: 'terminal', expectedSeverity: 'P2', maxAgeSec: 604_800 },
      { id: '17', rawStatus: 'Cancelled', rawSeverity: 'P3', expectedStatus: 'closed', expectedLifecycle: 'terminal', expectedSeverity: 'P3', maxAgeSec: 604_800 },
    ]

    const byId = new Map(cases.map(entry => [entry.id, entry]))
    const adapter = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        const id = args[args.indexOf('--id') + 1] ?? ''
        const entry = byId.get(id)!
        return okJson({
          status: 'success',
          data: {
            flow: {
              id: entry.id,
              status: entry.rawStatus,
              ...(entry.rawSeverity !== undefined ? { severity: entry.rawSeverity } : {}),
              updated_at: NOW_ISO,
            },
          },
        })
      },
    })

    for (const entry of cases) {
      const obs = observationSchema.parse(await adapter.get(oncallFlowKey(entry.id)))
      assert.equal(obs.fields.status, entry.expectedStatus)
      assert.equal(obs.fields.lifecycle, entry.expectedLifecycle)
      assert.equal(obs.fields.severity, entry.expectedSeverity)
      assert.deepEqual(obs.freshness, {
        maxAgeSec: entry.maxAgeSec,
        swrSec: entry.maxAgeSec / 2,
        sieSec: oncallSieSec,
      })
    }
  })

  it('doubles timeout backoff up to maxBackoffSec, ignores non-timeout errors, and resets on recovery', async () => {
    const responses: Result[] = [
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      { exitCode: 1, stdout: '', stderr: 'temporary 500 error' },
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      { exitCode: 124, stdout: '', stderr: 'CLI timeout' },
      okJson({ items: [{ id: '501', status: 'open', updated_at: NOW_ISO }], has_more: false }),
    ]
    const onCallAdapter = new OncallAdapter({
      onCall: true,
      clock: makeClock(),
      runner: async () => responses.shift()!,
    })

    assert.equal(onCallAdapter.currentIntervalSec(), 600)
    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 1_200)
    assert.equal(onCallAdapter.descriptor.queries[0]?.intervalSec, 1_200)

    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 2_400)

    await expectObservationError(onCallAdapter.discover('flows'), 'unavailable')
    assert.equal(onCallAdapter.currentIntervalSec(), 2_400)

    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 4_800)

    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 9_600)

    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 14_400)

    await expectObservationError(onCallAdapter.discover('flows'), 'timeout')
    assert.equal(onCallAdapter.currentIntervalSec(), 14_400)

    const recovered = await onCallAdapter.discover('flows')
    assert.equal(recovered.length, 1)
    assert.equal(onCallAdapter.currentIntervalSec(), 600)
    assert.equal(onCallAdapter.descriptor.queries[0]?.intervalSec, 600)

    let pageAttempt = 0
    const offDutyPage2Timeout = new OncallAdapter({
      onCall: false,
      maxBackoffSec: 10_000,
      clock: makeClock(),
      runner: async () => {
        pageAttempt++
        if (pageAttempt === 1) {
          return okJson({
            items: [{ id: '601', status: 'open', updated_at: NOW_ISO }],
            pagination: { page: 1, has_more: true },
          })
        }
        return { exitCode: 124, stdout: '', stderr: 'CLI timeout' }
      },
    })
    assert.equal(offDutyPage2Timeout.currentIntervalSec(), 3_600)
    await expectObservationError(offDutyPage2Timeout.discover('flows'), 'timeout')
    assert.equal(pageAttempt, 2)
    assert.equal(offDutyPage2Timeout.currentIntervalSec(), 7_200)
    await expectObservationError(offDutyPage2Timeout.discover('flows'), 'timeout')
    assert.equal(offDutyPage2Timeout.currentIntervalSec(), 10_000)
  })

  it('flags stale hanging active flows without dropping them', async () => {
    const exactBoundaryIso = new Date(NOW_MS - 14 * DAY_MS).toISOString()
    const pastBoundaryIso = new Date(NOW_MS - 14 * DAY_MS - 1).toISOString()
    const ancientIso = new Date(NOW_MS - 4_000 * HOUR_MS).toISOString()

    const adapter = new OncallAdapter({
      clock: makeClock(),
      runner: async () =>
        okJson({
          status: 'success',
          data: {
            items: [
              { id: '701', status: 'open', severity: 'P2', updated_at: exactBoundaryIso },
              { id: '702', status: 'open', severity: 'P2', updated_at: pastBoundaryIso },
              { id: '703', status: 'open', severity: 'P1', updated_at: ancientIso },
              { id: '704', status: 'open', severity: 'P2', created_at: ancientIso, updated_at: null },
              { id: '705', status: 'closed', severity: 'P2', updated_at: ancientIso },
            ],
            has_more: false,
          },
        }),
    })

    const observations = await adapter.discover('flows')
    assert.equal(observations.length, 5)
    assert.equal(observations[0]?.fields.staleIdle, false)
    assert.equal(observations[1]?.fields.staleIdle, true)
    assert.equal(observations[2]?.fields.staleIdle, true)
    assert.equal(observations[3]?.fields.staleIdle, true)
    assert.equal(observations[3]?.fields.updatedAt, null)
    assert.equal(observations[4]?.fields.staleIdle, false)

    const customThreshold = new OncallAdapter({
      clock: makeClock(),
      staleAfterDays: 3,
      runner: async () =>
        okJson({
          id: '706',
          status: 'open',
          updated_at: Math.floor((NOW_MS - 4 * DAY_MS) / 1000),
        }),
    })
    const fourDayOld = await customThreshold.get(oncallFlowKey('706'))
    assert.equal(fourDayOld.fields.staleIdle, true)
    assert.equal(fourDayOld.fields.staleAfterDays, 3)
  })

  it('classifies all 4 ObservationError kinds without leaking raw CLI output', async () => {
    const secret = 'SECRET_BEARER_TOKEN_XYZ_999'

    const authFromEnvelope = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { subtype: 'missing_scope', missing_scopes: ['oncall:flow:read'], message: secret },
        }),
        stderr: secret,
      }),
    })
    const authErr = await expectObservationError(
      authFromEnvelope.get(oncallFlowKey('10')),
      'auth_missing_scope',
      [secret],
    )
    assert.equal(authErr.kind === 'auth_missing_scope' ? authErr.scope : '', 'oncall:flow:read')

    const authFrom403 = new OncallAdapter({
      clock: makeClock(),
      runner: async () =>
        okJson({
          status: 'error',
          error: { status_code: 403, message: `forbidden ${secret}` },
        }),
    })
    const authErr403 = await expectObservationError(
      authFrom403.discover('flows'),
      'auth_missing_scope',
      [secret],
    )
    assert.equal(authErr403.kind === 'auth_missing_scope' ? authErr403.scope : '', 'oncall:flow:read')

    const notFoundEnvelope = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          status: 'error',
          error: { status_code: 404, code: 'ErrFlowNotFound', missing_scopes: null, message: secret },
        }),
        stderr: '',
      }),
    })
    await expectObservationError(notFoundEnvelope.get(oncallFlowKey('10')), 'not_found', [secret])

    const timeoutEnvelope = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({
        exitCode: 124,
        stdout: secret,
        stderr: `CLI timeout ${secret}`,
      }),
    })
    await expectObservationError(timeoutEnvelope.get(oncallFlowKey('10')), 'timeout', [secret])

    const gatewayTimeout = new OncallAdapter({
      clock: makeClock(),
      runner: async () =>
        okJson({
          status: 'error',
          error: { status_code: 504, message: secret },
        }),
    })
    await expectObservationError(gatewayTimeout.get(oncallFlowKey('10')), 'timeout', [secret])

    const spawnFailure = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({ exitCode: 127, stdout: '', stderr: `bytedcli: command not found ${secret}` }),
    })
    await expectObservationError(spawnFailure.get(oncallFlowKey('10')), 'unavailable', [secret])

    const overflowFailure = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({ exitCode: 125, stdout: '', stderr: `CLI response too large ${secret}` }),
    })
    await expectObservationError(overflowFailure.get(oncallFlowKey('10')), 'unavailable', [secret])

    const invalidJson = new OncallAdapter({
      clock: makeClock(),
      runner: async () => ({ exitCode: 0, stdout: `<html>${secret}</html>`, stderr: '' }),
    })
    await expectObservationError(invalidJson.get(oncallFlowKey('10')), 'unavailable', [secret])

    const throwingRunner = new OncallAdapter({
      clock: makeClock(),
      runner: async () => {
        throw new Error(`internal crash ${secret}`)
      },
    })
    await expectObservationError(throwingRunner.get(oncallFlowKey('10')), 'unavailable', [secret])
  })

  it('enforces canonical oncallFlowKey, preserves 64-bit numeric IDs, and rejects mismatched flow IDs', async () => {
    const longId = '7481234567890123456'
    const key = oncallFlowKey(longId)
    assert.equal(key, `ref:bytedance/oncall/entity/${longId}`)
    assert.equal(parseOncallFlowKey(key), longId)

    const seenArgs: string[][] = []
    const adapter = new OncallAdapter({
      clock: makeClock(),
      runner: async (_command, args) => {
        seenArgs.push([...args])
        return {
          exitCode: 0,
          stdout: `{"status":"success","data":{"id":${longId},"status":"open","severity":"P1","updated_at":"${NOW_ISO}"}}`,
          stderr: '',
        }
      },
    })

    const obs = await adapter.get(key)
    assert.equal(obs.entityKey, key)
    assert.equal(obs.fields.flowId, longId)
    assert.deepEqual(seenArgs, [commandFor('flow', { number: longId }).args])

    let calledOnInvalidKey = false
    const guardAdapter = new OncallAdapter({
      clock: makeClock(),
      runner: async () => {
        calledOnInvalidKey = true
        return okJson({ id: '999', status: 'open', updated_at: NOW_ISO })
      },
    })
    await expectObservationError(guardAdapter.get('ref:bytedance/bpm/entity/123'), 'not_found')
    await expectObservationError(guardAdapter.get('ref:bytedance/oncall/entity/0'), 'not_found')
    await expectObservationError(guardAdapter.get('ref:bytedance/oncall/entity/%31%32'), 'not_found')
    await expectObservationError(guardAdapter.get('not-a-ref'), 'not_found')
    assert.equal(calledOnInvalidKey, false)

    await expectObservationError(guardAdapter.get(oncallFlowKey('123')), 'not_found')
    await expectObservationError(guardAdapter.discover('unknown-query'), 'unavailable')
  })

  it('derives responsibility facts across active, stale, waiting_other, released, resolved, and closed flows', async () => {
    const adapter = new OncallAdapter({
      clock: makeClock(),
      selfIds: ['u_self', 'me@example.com'],
      runner: async (_command, args) => {
        const id = args[args.indexOf('--id') + 1]
        switch (id) {
          case '1':
            return okJson({
              id: '1',
              status: 'open',
              severity: 'P1',
              assignee: { user_id: 'u_self' },
              updated_at: NOW_ISO,
            })
          case '2':
            return okJson({
              id: '2',
              status: 'open',
              severity: 'P2',
              assignee: 'me@example.com',
              updated_at: new Date(NOW_MS - 20 * DAY_MS).toISOString(),
            })
          case '3':
            return okJson({
              id: '3',
              status: '待用户反馈',
              severity: 'P2',
              assignee: { user_id: 'u_self' },
              updated_at: NOW_ISO,
            })
          case '4':
            return okJson({
              id: '4',
              status: 'open',
              severity: 'P1',
              assignee: { user_id: 'u_other' },
              updated_at: NOW_ISO,
            })
          case '5':
            return okJson({
              id: '5',
              status: '已解决',
              severity: 'P1',
              assignee: { user_id: 'u_self' },
              updated_at: NOW_ISO,
            })
          default:
            return okJson({
              id: '6',
              status: '已关闭',
              severity: 'P1',
              assignee: { user_id: 'u_self' },
              updated_at: NOW_ISO,
            })
        }
      },
    })

    const pending = adapter.responsibility(await adapter.get(oncallFlowKey('1')))
    assert.equal(pending?.phase, 'pending_me')
    assert.equal(pending?.category, 'oncall')
    assert.equal(pending?.revision, NOW_MS)
    assert.equal(pending?.conclusion, '1 · 待我处理')
    assert.equal(pending?.conclusionEn, '1 · Assigned to me')

    const stale = adapter.responsibility(await adapter.get(oncallFlowKey('2')))
    assert.equal(stale?.phase, 'pending_me')
    assert.equal(stale?.revision, NOW_MS - 20 * DAY_MS)
    assert.equal(stale?.conclusion, '2 · 待我处理（陈年待办）')
    assert.equal(stale?.conclusionEn, '2 · Assigned to me (stale)')

    const waiting = adapter.responsibility(await adapter.get(oncallFlowKey('3')))
    assert.equal(waiting?.phase, 'waiting_other')
    assert.equal(waiting?.conclusion, '3 · 等待对方反馈')

    const released = adapter.responsibility(await adapter.get(oncallFlowKey('4')))
    assert.equal(released?.phase, 'released')
    assert.equal(released?.conclusion, '4 · 当前未指派给我')

    const resolved = adapter.responsibility(await adapter.get(oncallFlowKey('5')))
    assert.equal(resolved?.phase, 'done')
    assert.equal(resolved?.resolutionScope, undefined)
    assert.equal(resolved?.conclusion, '5 · 已解决')

    const closed = adapter.responsibility(await adapter.get(oncallFlowKey('6')))
    assert.equal(closed?.phase, 'done')
    assert.equal(closed?.resolutionScope, 'final-instance')
    assert.equal(closed?.conclusion, '6 · 已关闭')

    assert.equal(
      adapter.responsibility({
        entityKey: oncallFlowKey('1'),
        entityType: oncallEntityType,
        status: 'error',
        error: { kind: 'timeout', message: 'Oncall request timed out' },
        observedAt: NOW_ISO,
        source: { capability: oncallCapabilityName, command: 'flow', args: ['1'] },
        freshness: { maxAgeSec: 300, swrSec: 150, sieSec: oncallSieSec },
        fields: {},
      }),
      null,
    )
    assert.equal(
      adapter.responsibility({
        entityKey: 'ref:bytedance/bpm/entity/1',
        entityType: 'bpm.ticket',
        status: 'ok',
        observedAt: NOW_ISO,
        source: { capability: 'bpm', command: 'bpmGet', args: ['1'] },
        freshness: { maxAgeSec: 900, swrSec: 450, sieSec: oncallSieSec },
        fields: { status: 'active' },
      }),
      null,
    )
  })
})
