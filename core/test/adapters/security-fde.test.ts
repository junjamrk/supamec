import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { VirtualClock } from '../../clock.ts'
import { observationErrorSchema, observationSchema, type Observation, type ObservationError } from '../../domain.ts'
import { commandFor, type Result, type Runner } from '../../adapters/commands.ts'
import { bytesocRiskKey, securityFdeRiskKey } from '../../adapters/keys.ts'
import {
  SecurityFdeAdapter,
  securityFdeCapabilityName,
  securityFdeEntityType,
  securityFdeReadScope,
  securityFdeRoute,
} from '../../adapters/security-fde.ts'

const nowIso = '2026-12-04T09:00:00.000Z'
const riskIdA = '507f1f77bcf86cd799439011'
const riskIdB = '507f1f77bcf86cd799439022'
const riskIdC = '507f1f77bcf86cd799439033'
const riskIdD = '507f1f77bcf86cd799439044'
const keyA = securityFdeRiskKey(riskIdA)
const keyB = securityFdeRiskKey(riskIdB)
const keyC = securityFdeRiskKey(riskIdC)
const keyD = securityFdeRiskKey(riskIdD)

const helpWithMine = [
  'Usage: bytedcli security-fde risk list [options]',
  '',
  'Options:',
  '  --scene <scene>  Scene (poc|delivery)',
  '  --mine           Only list risks assigned to me',
  '  --all            Fetch all pages',
].join('\n')

const helpWithShortMine = '  -m, --mine  Only list risks assigned to me\n'
const helpWithoutMine = [
  'Usage: bytedcli security-fde risk list [options]',
  '  Note: --mine is not available in this version',
  '  --mine-only      Unrelated flag',
  '  --scene <scene>  Scene (poc|delivery)',
  '  --all            Fetch all pages',
].join('\n')

function okJson(data: Record<string, unknown>): Result {
  return { exitCode: 0, stdout: JSON.stringify({ status: 'success', data }), stderr: '' }
}

function errJson(error: unknown, exitCode = 1, onStderr = false): Result {
  const payload = JSON.stringify({ status: 'error', error })
  return onStderr
    ? { exitCode, stdout: '', stderr: payload }
    : { exitCode, stdout: payload, stderr: '' }
}

async function expectObservationError(promise: Promise<unknown>): Promise<ObservationError> {
  let caught: unknown
  await assert.rejects(promise, error => {
    caught = error
    return true
  })
  return observationErrorSchema.parse(caught)
}

function recordRunner(handler: (command: string, args: readonly string[]) => Promise<Result> | Result) {
  const calls: { command: string, args: string[] }[] = []
  const runner: Runner = async (command, args) => {
    calls.push({ command, args: [...args] })
    return handler(command, args)
  }
  return { calls, runner }
}

const riskHelpCmd = commandFor('riskHelp')
const myRisksCmd = commandFor('myRisks')

function isCommand(command: string, args: readonly string[], expected: { command: string, args: string[] }): boolean {
  return command === expected.command
    && args.length === expected.args.length
    && args.every((arg, index) => arg === expected.args[index])
}

describe('SecurityFdeAdapter', () => {
  it('exposes the expected constants and capability descriptor', () => {
    const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso) })
    assert.equal(securityFdeCapabilityName, 'security-fde')
    assert.equal(securityFdeEntityType, 'security.risk')
    assert.deepEqual(securityFdeRoute, { platform: 'bytedance', tenant: 'security-fde' })
    assert.equal(adapter.descriptor.name, 'security-fde')
    assert.deepEqual(adapter.descriptor.entityTypes, ['security.risk'])
    assert.equal(adapter.descriptor.queries.length, 1)
    assert.equal(adapter.descriptor.queries[0]?.name, 'myRisks')
    assert.deepEqual(adapter.descriptor.queries[0]?.freshness, {
      maxAgeSec: 43_200,
      swrSec: 21_600,
      sieSec: 86_400,
    })
  })

  it('probes riskHelp for --mine, caches support, and parses nested records[].values and flat lists', async () => {
    const { calls, runner } = recordRunner((command, args) => {
      if (isCommand(command, args, riskHelpCmd)) {
        return { exitCode: 0, stdout: helpWithMine, stderr: '' }
      }
      if (isCommand(command, args, myRisksCmd)) {
        return okJson({
          records: [
            {
              id: riskIdA.toUpperCase(),
              projectType: 'delivery',
              values: {
                risk_name: 'TLS certificate expiring',
                status: 'open',
                risk_level: '高危',
                due_at: '2026-12-06T09:00:00Z',
                updated_at: '2026-12-04T08:00:00Z',
                customer_name: 'Acme',
                url: 'https://orbit.example.test/risk/1',
                content: 'sensitive raw body excluded from fields',
              },
            },
          ],
        })
      }
      throw new Error('Unexpected command')
    })

    const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
    const first = await adapter.discover('myRisks')
    const second = await adapter.discover('myRisks')

    assert.equal(calls.length, 3)
    assert.deepEqual(calls[0], riskHelpCmd)
    assert.deepEqual(calls[1], myRisksCmd)
    assert.deepEqual(calls[2], myRisksCmd)

    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    const obs = observationSchema.parse(first[0])
    assert.equal(obs.status, 'ok')
    assert.equal(obs.entityKey, keyA)
    assert.equal(obs.entityType, securityFdeEntityType)
    assert.equal(obs.observedAt, nowIso)
    assert.equal(obs.fields.riskId, riskIdA)
    assert.equal(obs.fields.title, 'TLS certificate expiring')
    assert.equal(obs.fields.severity, 'high')
    assert.equal(obs.fields.isP0Severity, true)
    assert.equal(obs.fields.lifecycle, 'active')
    assert.equal(obs.fields.waitingOn, 'me')
    assert.equal(obs.fields.customerName, 'Acme')
    assert.equal(obs.fields.url, 'https://orbit.example.test/risk/1')
    assert.ok(!JSON.stringify(obs).includes('sensitive raw body excluded'))
  })

  it('accepts short-flag --mine syntax and skips probing when probeMineFlag is false', async () => {
    const shortProbe = recordRunner((command, args) => {
      if (isCommand(command, args, riskHelpCmd)) {
        return { exitCode: 0, stdout: helpWithShortMine, stderr: '' }
      }
      return okJson({ items: [{ id: riskIdA, title: 'Risk A', status: 'open', severity: 'low' }] })
    })
    const probed = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner: shortProbe.runner })
    const probedItems = await probed.discover('myRisks')
    assert.equal(probedItems.length, 1)
    assert.equal(shortProbe.calls.length, 2)

    const unprobed = recordRunner(() =>
      okJson({ risks: [{ id: riskIdB, title: 'Risk B', status: 'open', severity: 'medium' }] }))
    const skipped = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner: unprobed.runner,
      probeMineFlag: false,
    })
    const skippedItems = await skipped.discover('myRisks')
    assert.equal(skippedItems.length, 1)
    assert.equal(skippedItems[0]?.entityKey, keyB)
    assert.deepEqual(unprobed.calls, [myRisksCmd])
  })

  it('throws typed unavailable without calling myRisks when --mine is absent in riskHelp', async () => {
    const { calls, runner } = recordRunner((command, args) => {
      if (isCommand(command, args, riskHelpCmd)) {
        return { exitCode: 0, stdout: helpWithoutMine, stderr: '' }
      }
      assert.fail('myRisks or unscoped list must never be invoked when --mine is absent')
    })

    const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
    const firstErr = await expectObservationError(adapter.discover('myRisks'))
    const secondErr = await expectObservationError(adapter.discover('myRisks'))
    assert.equal(firstErr.kind, 'unavailable')
    assert.equal(secondErr.kind, 'unavailable')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], riskHelpCmd)
  })

  it('does not cache transient riskHelp failures and allows recovery on retry', async () => {
    let attempts = 0
    const { calls, runner } = recordRunner((command, args) => {
      if (isCommand(command, args, riskHelpCmd)) {
        attempts += 1
        if (attempts === 1) return { exitCode: 124, stdout: '', stderr: 'CLI timeout' }
        return { exitCode: 0, stdout: helpWithMine, stderr: '' }
      }
      return okJson({ records: [] })
    })

    const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
    const err = await expectObservationError(adapter.discover('myRisks'))
    assert.equal(err.kind, 'timeout')
    assert.deepEqual(await adapter.discover('myRisks'), [])
    assert.equal(calls.length, 3)
  })

  it('filters discover rows by configured ownerIds across owner, assignee, and handlers fields', async () => {
    const { runner } = recordRunner(() => okJson({
      records: [
        { id: riskIdA, values: { risk_name: 'Mine via owner', status: 'open', owner: 'alice' } },
        { id: riskIdB, values: { risk_name: 'Someone else assignee', status: 'open', assignee: { user_id: 'bob' } } },
        { id: riskIdC, values: { risk_name: 'Shared handler', status: 'open', handlers: [{ email: 'carol@example.test' }, { open_id: 'ou_alice' }] } },
        { id: riskIdD, values: { risk_name: 'No owner column', status: 'open', owner: null } },
        { id: '507f1f77bcf86cd799439055', values: { risk_name: 'Display name only', status: 'open', owner: { display_name: 'alice' } } },
      ],
    }))

    const adapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner,
      ownerIds: ['alice', 'ou_alice'],
      probeMineFlag: false,
    })
    const items = await adapter.discover('myRisks')
    assert.deepEqual(items.map(item => item.entityKey), [keyA, keyC, keyD])
    assert.throws(() => new SecurityFdeAdapter({ ownerIds: ['   '] }))
  })

  it('normalizes severity and marks only critical and high as P0', async () => {
    const cases: readonly [unknown, string, boolean][] = [
      ['critical', 'critical', true],
      ['严重', 'critical', true],
      ['极高', 'critical', true],
      ['high', 'high', true],
      [{ name: '高危' }, 'high', true],
      ['medium', 'medium', false],
      ['中危', 'medium', false],
      ['low', 'low', false],
      ['低危', 'low', false],
      ['custom-tier', 'unknown', false],
      ['constructor', 'unknown', false],
      [undefined, 'unknown', false],
    ]
    for (const [rawSeverity, expectedSeverity, expectedP0] of cases) {
      const { runner } = recordRunner(() => okJson({
        id: riskIdA,
        riskName: 'Severity check',
        status: 'open',
        ...(rawSeverity !== undefined ? { severity: rawSeverity } : {}),
      }))
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
      const obs = observationSchema.parse(await adapter.get(keyA))
      assert.equal(obs.fields.severity, expectedSeverity)
      assert.equal(obs.fields.isP0Severity, expectedP0)
    }
  })

  it('classifies terminal and active lifecycles and computes freshness windows', async () => {
    const terminalStates = [
      '已修复', '已解决', '已关闭', '已忽略', '已豁免', '误报', '已解除',
      'fixed', 'resolved', 'closed', 'ignored', 'accepted', 'false_positive', 'false-positive', 'done',
    ]
    for (const status of terminalStates) {
      const { runner } = recordRunner(() => okJson({
        id: riskIdA,
        status,
        dueAt: '2026-12-01T00:00:00Z',
      }))
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
      const obs = await adapter.get(keyA)
      assert.equal(obs.fields.lifecycle, 'terminal', `expected terminal for ${status}`)
      assert.equal(obs.fields.waitingOn, 'nobody')
      assert.deepEqual(obs.freshness, { maxAgeSec: 604_800, swrSec: 302_400, sieSec: 86_400 })
    }

    const freshnessCases: readonly [string, unknown, number][] = [
      ['active without dueAt', undefined, 43_200],
      ['active due beyond 24h', '2026-12-05T09:00:01Z', 43_200],
      ['active due at exact 24h boundary', '2026-12-05T09:00:00Z', 3_600],
      ['active due within 24h', '2026-12-04T15:00:00Z', 3_600],
      ['active overdue ISO', '2026-12-03T09:00:00Z', 3_600],
      ['active overdue unix seconds', Math.floor(Date.parse('2026-12-04T08:00:00Z') / 1000), 3_600],
    ]
    for (const [label, dueAt, expectedMaxAge] of freshnessCases) {
      const { runner } = recordRunner(() => okJson({
        id: riskIdA,
        status: '待处理',
        ...(dueAt !== undefined ? { dueAt } : {}),
      }))
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
      const obs = await adapter.get(keyA)
      assert.equal(obs.fields.lifecycle, 'active', label)
      assert.deepEqual(
        obs.freshness,
        { maxAgeSec: expectedMaxAge, swrSec: expectedMaxAge / 2, sieSec: 86_400 },
        label,
      )
    }
  })

  it('rejects ByteSOC and non-canonical keys with not_found without running commands', async () => {
    const { calls, runner } = recordRunner(() => {
      assert.fail('runner must not be called for invalid or ByteSOC entity keys')
    })
    const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner })
    const invalidKeys = [
      bytesocRiskKey('soc-leak-123'),
      bytesocRiskKey(riskIdA),
      `ref:bytedance/security-fde/entity/${riskIdA.toUpperCase()}`,
      'ref:bytedance/bpm/entity/12345',
      'not-a-ref',
    ]
    for (const badKey of invalidKeys) {
      const err = await expectObservationError(adapter.get(badKey))
      assert.deepEqual(err, { kind: 'not_found', message: 'Security FDE risk not found' })
    }
    assert.equal(calls.length, 0)
  })

  it('maps ErrRiskNotFound and all four ObservationError kinds without leaking raw output', async () => {
    const secret = 'TOP_SECRET_DIAGNOSTIC_TOKEN'
    const notFoundResults: Result[] = [
      errJson({ code: 'ErrRiskNotFound', message: secret }),
      errJson({ code: 'errrisknotfound', message: secret }),
      errJson({ code: 'ERR_RISK_NOT_FOUND', message: secret }),
      errJson({ status_code: 500, message: `rpc failed: ErrRiskNotFound ${secret}` }),
      errJson({ code: 'ErrRiskNotFound', message: secret }, 0),
      errJson({ code: 'ErrRiskNotFound', message: secret }, 1, true),
      errJson({ status_code: 404, message: secret }),
      { exitCode: 1, stdout: '', stderr: `ERROR code=ErrRiskNotFound detail=${secret}` },
      { exitCode: 1, stdout: '', stderr: `HTTP 404 ${secret}` },
    ]
    for (const result of notFoundResults) {
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner: async () => result })
      const err = await expectObservationError(adapter.get(keyA))
      assert.deepEqual(err, { kind: 'not_found', message: 'Security FDE risk not found' })
      assert.ok(!JSON.stringify(err).includes(secret))
    }

    const authResults: Result[] = [
      errJson({ status_code: 401, message: secret }),
      errJson({ status_code: 403, message: secret }),
      errJson({ code: 'missing_scope', message: secret }),
      errJson({ subtype: 'missing_scope', message: secret }),
      errJson({ status_code: 500, code: 'Unauthorized', message: secret }),
      { exitCode: 1, stdout: '', stderr: `HTTP 403 ${secret}` },
      { exitCode: 1, stdout: '', stderr: `missing_scope ${secret}` },
    ]
    for (const result of authResults) {
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner: async () => result })
      const err = await expectObservationError(adapter.get(keyA))
      if (err.kind !== 'auth_missing_scope') assert.fail(`expected auth_missing_scope, got ${err.kind}`)
      assert.equal(err.scope, securityFdeReadScope)
      assert.ok(!JSON.stringify(err).includes(secret))
    }

    const timeoutResults: Result[] = [
      { exitCode: 124, stdout: secret, stderr: `CLI timeout ${secret}` },
      errJson({ status_code: 408, message: secret }),
      errJson({ status_code: 504, message: secret }),
      { exitCode: 1, stdout: '', stderr: `HTTP 504 ${secret}` },
    ]
    for (const result of timeoutResults) {
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner: async () => result })
      const err = await expectObservationError(adapter.get(keyA))
      assert.equal(err.kind, 'timeout')
      assert.ok(!JSON.stringify(err).includes(secret))
    }

    const unavailableResults: Result[] = [
      errJson({ status_code: 500, code: 'INTERNAL', message: secret }),
      { exitCode: 0, stdout: `not-json ${secret}`, stderr: '' },
      { exitCode: 1, stdout: secret, stderr: `generic crash ${secret}` },
      { exitCode: 125, stdout: '', stderr: 'CLI response too large' },
      { exitCode: 127, stdout: '', stderr: 'ENOENT' },
      okJson({ id: riskIdA, scene: 'poc', status: 'open' }),
    ]
    for (const result of unavailableResults) {
      const adapter = new SecurityFdeAdapter({ clock: new VirtualClock(nowIso), runner: async () => result })
      const err = await expectObservationError(adapter.get(keyA))
      assert.equal(err.kind, 'unavailable')
      assert.ok(!JSON.stringify(err).includes(secret))
    }

    const throwingAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner: async () => { throw new Error(secret) },
    })
    const thrownErr = await expectObservationError(throwingAdapter.get(keyA))
    assert.equal(thrownErr.kind, 'unavailable')
    assert.ok(!JSON.stringify(thrownErr).includes(secret))
  })

  it('rejects returned risk ID mismatches, incomplete lists, conflicting duplicates, and unknown queries', async () => {
    const mismatchAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner: async () => okJson({ id: riskIdB, status: 'open' }),
    })
    assert.equal((await expectObservationError(mismatchAdapter.get(keyA))).kind, 'unavailable')

    const conflictIdAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner: async () => okJson({ id: riskIdA, risk_id: riskIdB, status: 'open' }),
    })
    assert.equal((await expectObservationError(conflictIdAdapter.get(keyA))).kind, 'unavailable')

    const uppercaseCalls = recordRunner(() => okJson({ id: riskIdA.toUpperCase(), status: 'open', url: 'javascript:alert(1)' }))
    const uppercaseSameIdAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      runner: uppercaseCalls.runner,
    })
    const normalized = await uppercaseSameIdAdapter.get(keyA)
    assert.deepEqual(uppercaseCalls.calls, [commandFor('risk', { risk: riskIdA })])
    assert.equal(normalized.entityKey, keyA)
    assert.equal(normalized.fields.riskId, riskIdA)
    assert.equal(Object.hasOwn(normalized.fields, 'url'), false)

    const incompleteListAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      probeMineFlag: false,
      runner: async () => okJson({ complete: false, records: [{ id: riskIdA, status: 'open' }] }),
    })
    assert.equal((await expectObservationError(incompleteListAdapter.discover('myRisks'))).kind, 'unavailable')

    const dupConflictAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      probeMineFlag: false,
      runner: async () => okJson({
        records: [
          { id: riskIdA, status: 'open', severity: 'high' },
          { id: riskIdA, status: 'closed', severity: 'high' },
        ],
      }),
    })
    assert.equal((await expectObservationError(dupConflictAdapter.discover('myRisks'))).kind, 'unavailable')

    const dupIdenticalAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      probeMineFlag: false,
      runner: async () => okJson({
        records: [
          { id: riskIdA, status: 'open', severity: 'high' },
          { id: riskIdA.toUpperCase(), status: 'open', severity: 'high' },
        ],
      }),
    })
    const deduped = await dupIdenticalAdapter.discover('myRisks')
    assert.equal(deduped.length, 1)
    assert.equal(deduped[0]?.entityKey, keyA)

    assert.equal((await expectObservationError(dupConflictAdapter.discover('otherQuery'))).kind, 'unavailable')
  })

  it('derives responsibility facts for pending_me, released, done, and invalid observations', async () => {
    const updatedAt = '2026-12-04T08:30:00.000Z'
    const updatedAtMs = Date.parse(updatedAt)

    const adapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      ownerIds: ['alice'],
      runner: async () => okJson({
        id: riskIdA,
        riskName: 'Open S3 bucket',
        status: 'open',
        severity: 'critical',
        owner: 'alice',
        updatedAt,
      }),
    })

    const pendingObs = await adapter.get(keyA)
    if (pendingObs.status !== 'ok') assert.fail('expected ok observation')
    assert.deepEqual(adapter.responsibility(pendingObs), {
      phase: 'pending_me',
      revision: updatedAtMs,
      policy: 'security-fde-delivery-risk-v1',
      conclusion: 'Open S3 bucket · 待处理（严重风险）',
      conclusionEn: 'Open S3 bucket · Action required (critical risk)',
      category: 'security',
    })

    const reassignedAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      ownerIds: ['alice'],
      runner: async () => okJson({
        id: riskIdA,
        riskName: 'Open S3 bucket',
        status: 'open',
        severity: 'high',
        owner: 'bob',
        updatedAt,
      }),
    })
    const reassignedObs = await reassignedAdapter.get(keyA)
    assert.equal(reassignedObs.fields.waitingOn, 'other')
    assert.deepEqual(reassignedAdapter.responsibility(reassignedObs), {
      phase: 'released',
      revision: updatedAtMs,
      policy: 'security-fde-delivery-risk-v1',
      conclusion: 'Open S3 bucket · 当前非本人负责',
      conclusionEn: 'Open S3 bucket · Not assigned to me',
      category: 'security',
    })

    const resolvedAdapter = new SecurityFdeAdapter({
      clock: new VirtualClock(nowIso),
      ownerIds: ['alice'],
      runner: async () => okJson({
        id: riskIdA,
        riskName: 'Open S3 bucket',
        status: '已修复',
        severity: 'critical',
        owner: 'alice',
        updatedAt,
      }),
    })
    const resolvedObs = await resolvedAdapter.get(keyA)
    assert.deepEqual(resolvedAdapter.responsibility(resolvedObs), {
      phase: 'done',
      revision: updatedAtMs,
      policy: 'security-fde-delivery-risk-v1',
      conclusion: 'Open S3 bucket · 风险已关闭',
      conclusionEn: 'Open S3 bucket · Risk closed',
      resolutionScope: 'final-instance',
      category: 'security',
    })

    const errorObs: Observation = {
      entityKey: keyA,
      entityType: securityFdeEntityType,
      fields: {},
      observedAt: nowIso,
      source: { capability: securityFdeCapabilityName, command: 'risk', args: [riskIdA] },
      freshness: { maxAgeSec: 43_200, swrSec: 21_600, sieSec: 86_400 },
      status: 'error',
      error: { kind: 'unavailable', message: 'Security FDE source unavailable' },
    }
    assert.equal(adapter.responsibility(errorObs), null)
    assert.equal(adapter.responsibility({ ...pendingObs, entityKey: bytesocRiskKey('soc-1') }), null)
    assert.equal(adapter.responsibility({ ...pendingObs, entityType: 'bpm.ticket' }), null)
    assert.equal(adapter.responsibility({ ...pendingObs, fields: { ...pendingObs.fields, revision: 'bad' } }), null)
  })
})
