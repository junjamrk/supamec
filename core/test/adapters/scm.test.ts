import assert from 'node:assert/strict'
import { it } from 'node:test'
import { commandFor, type Result, type Runner } from '../../adapters/commands.ts'
import { parseScmVersionKey, scmVersionKey } from '../../adapters/keys.ts'
import {
  ScmAdapter,
  maxRunningPollSec,
  nextRunningPollSec,
  runningMaxAgeSec,
  scmCapabilityName,
  scmDiscoveryIntervalSec,
  scmEntityType,
  scmMaxRepoIntervalSec,
  scmReadScope,
  scmRoute,
  scmSieSec,
  terminalMaxAgeSec,
  watchedRepoTtlMs,
} from '../../adapters/scm.ts'
import { Capabilities } from '../../capabilities.ts'
import { VirtualClock } from '../../clock.ts'
import { observationErrorSchema, observationSchema, type Observation, type ObservationError } from '../../domain.ts'
import { entityLookupRouteSchema } from '../../ports.ts'
import { Store } from '../../storage/store.ts'

const min = 60_000
const day = 86_400_000
const baseMs = Date.parse('2026-12-03T10:00:00.000Z')
const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString()

const ugflowRepo = 'growth/ugflow/platform'
const selfIds = ['ou_self', 'alice@example.test']

function okJson(payload: unknown): Result {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '' }
}

async function expectError(
  action: () => Promise<unknown>,
  expectedKind: ObservationError['kind'],
  options: { secret?: string, scope?: string } = {},
): Promise<ObservationError> {
  try {
    await action()
  } catch (error: unknown) {
    const parsed = observationErrorSchema.parse(error)
    assert.equal(parsed.kind, expectedKind)
    if (options.scope !== undefined) {
      if (parsed.kind !== 'auth_missing_scope') assert.fail(`Expected auth_missing_scope, got ${parsed.kind}`)
      assert.equal(parsed.scope, options.scope)
    }
    if (options.secret !== undefined) {
      assert.equal(JSON.stringify(parsed).includes(options.secret), false)
    }
    return parsed
  }
  assert.fail(`Expected rejection with kind ${expectedKind}`)
}

function recordingRunner(handler: (repo: string) => Result | Promise<Result>): {
  calls: { command: string, args: string[] }[]
  run: Runner
} {
  const calls: { command: string, args: string[] }[] = []
  const run: Runner = async (command, args) => {
    calls.push({ command, args: [...args] })
    const repo = args[5]
    if (typeof repo !== 'string') assert.fail('Expected repository operand in argv')
    const expected = commandFor('versions', { repo })
    assert.equal(command, expected.command)
    assert.deepEqual([...args], expected.args)
    return handler(repo)
  }
  return { calls, run }
}

it('exposes descriptor metadata and manages static plus 7-day dynamic watched repositories', async () => {
  assert.equal(watchedRepoTtlMs, 7 * day)
  const clock = new VirtualClock(baseMs)
  const { calls, run } = recordingRunner(() => okJson({ status: 'success', data: { versions: [] } }))
  const adapter = new ScmAdapter({ repositories: [ugflowRepo, ugflowRepo], selfIds }, clock, run)

  assert.equal(adapter.descriptor.name, scmCapabilityName)
  assert.deepEqual(adapter.descriptor.entityTypes, [scmEntityType])
  assert.deepEqual(adapter.descriptor.queries, [{
    name: 'versions',
    intervalSec: scmDiscoveryIntervalSec,
    freshness: { maxAgeSec: 1_800, swrSec: 900, sieSec: scmSieSec },
  }])
  assert.equal(adapter.descriptor.evidence, undefined)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo])

  const dynRepo = 'infra/ci/worker'
  const secondDyn = 'infra/ci/worker-canary'
  adapter.watchRepository(dynRepo)
  adapter.watchRepository(secondDyn, baseMs + day)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo, dynRepo, secondDyn])

  const routes = entityLookupRouteSchema.array().parse(adapter.descriptor.lookupRoutes)
  assert.deepEqual(routes.map(r => [r.platform, r.tenant, r.nativeIdPrefix, r.entityType]), [
    [scmRoute.platform, scmRoute.tenant, `${ugflowRepo}@`, scmEntityType],
    [scmRoute.platform, scmRoute.tenant, `${dynRepo}@`, scmEntityType],
    [scmRoute.platform, scmRoute.tenant, `${secondDyn}@`, scmEntityType],
  ])

  // Older out-of-order card must not shorten an existing watch window.
  adapter.watchRepository(secondDyn, baseMs)
  await clock.advanceBy(watchedRepoTtlMs - 1)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo, dynRepo, secondDyn])

  // At exactly 7 days, dynRepo expires while secondDyn (at baseMs + 1d) and static repo remain.
  await clock.advanceBy(1)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo, secondDyn])

  // Refreshing secondDyn extends it another 7 days from the refresh timestamp.
  adapter.watchRepository(secondDyn)
  await clock.advanceBy(6 * day)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo, secondDyn])
  await clock.advanceBy(day)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo])

  // Already-expired backfilled build card is ignored, and static repos are never pruned.
  adapter.watchRepository('legacy/old/repo', clock.now().getTime() - watchedRepoTtlMs)
  adapter.watchRepository(ugflowRepo, 0)
  assert.deepEqual(adapter.activeRepositories(), [ugflowRepo])

  // Invalid repository operands are rejected at the boundary.
  for (const bad of ['single', '../escape', 'group/../secret', 'group/a..b', '-flag/repo', 'group/repo --all']) {
    assert.throws(() => new ScmAdapter({ repositories: [bad], selfIds }, clock, run), TypeError)
    assert.throws(() => adapter.watchRepository(bad), TypeError)
  }

  assert.deepEqual(await adapter.discover('versions'), [])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], commandFor('versions', { repo: ugflowRepo }))
})

it('resolves RFC growth/ugflow/platform superseded failure as done citing winning version and key', async () => {
  const clock = new VirtualClock(baseMs + 60 * min)
  const failedKey = scmVersionKey(ugflowRepo, '1.0.10')
  const successKey = scmVersionKey(ugflowRepo, '1.0.11')
  assert.equal(failedKey, 'ref:bytedance/scm/entity/growth%2Fugflow%2Fplatform%401.0.10')
  assert.deepEqual(parseScmVersionKey(failedKey), { repo: ugflowRepo, version: '1.0.10' })

  const rows = [
    {
      version: '1.0.11',
      status: 'SUCCESS',
      branch: 'refs/heads/main',
      commit: 'def5678',
      creator: { open_id: 'ou_teammate' },
      created_at: iso(25 * min),
      finished_at: iso(30 * min),
    },
    {
      version: '1.0.10',
      status: 'FAILED',
      branch: 'main',
      commit: 'abc1234',
      creator: { open_id: 'ou_self', email: 'alice@example.test' },
      created_at: iso(0),
      finished_at: iso(5 * min),
    },
  ]

  for (const ordered of [rows, [...rows].reverse()]) {
    const { run } = recordingRunner(() => okJson({ status: 'success', data: { versions: ordered } }))
    const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, run)
    const items = await adapter.discover('versions')
    assert.equal(items.length, 2)
    for (const item of items) observationSchema.parse(item)

    const failed: (typeof items)[number] | undefined = items.find(item => item.entityKey === failedKey)
    assert.ok(failed)
    assert.equal(failed.fields.status, 'failed')
    assert.equal(failed.fields.lifecycle, 'terminal')
    assert.equal(failed.fields.isMine, true)
    assert.equal(failed.fields.waitingOn, 'nobody')
    assert.equal(failed.fields.superseded, true)
    assert.equal(failed.fields.supersededByVersion, '1.0.11')
    assert.equal(failed.fields.supersededByKey, successKey)
    assert.equal(failed.fields.supersededAt, baseMs + 30 * min)

    const fact = adapter.responsibility(failed)
    assert.ok(fact)
    assert.equal(fact.phase, 'done')
    assert.equal(fact.category, 'build')
    assert.equal(fact.resolutionScope, 'final-instance')
    assert.equal(fact.revision, baseMs + 30 * min)
    assert.ok(fact.conclusion.includes('1.0.11'))
    assert.ok(fact.conclusionEn?.includes('1.0.11'))

    const teammateSuccess = items.find(item => item.entityKey === successKey)
    assert.ok(teammateSuccess)
    assert.equal(adapter.responsibility(teammateSuccess)?.phase, 'released')
  }
})

it('keeps unsuperseded failures pending_me, isolates branches, and handles fail-succeed-fail', async () => {
  const clock = new VirtualClock(baseMs + 90 * min)
  const { run } = recordingRunner(() => okJson({
    code: 0,
    data: {
      items: [
        // Branch A fails at +0m; later success is on Branch B at +20m -> Branch A stays pending_me.
        { version: '2.0.1', status: 'failed', branch: 'feat/alpha', trigger_by: 'alice@example.test', created_at: iso(0) },
        { version: '2.0.2', status: 'succeeded', branch: 'feat/beta', trigger_by: 'alice@example.test', created_at: iso(20 * min) },
        // Branch C: fail -> succeed -> succeed -> fail. First failure superseded by newest success (2.1.3), latest failure pending_me.
        { version: '2.1.1', status: 'failed', branch: 'feat/gamma', trigger_by: 'ou_self', created_at: iso(5 * min) },
        { version: '2.1.2', status: 'success', branch: 'feat/gamma', trigger_by: 'ou_self', created_at: iso(10 * min), finished_at: iso(11 * min) },
        { version: '2.1.3', status: 'succeeded', branch: 'feat/gamma', trigger_by: 'ou_self', created_at: iso(15 * min), finished_at: iso(17 * min) },
        { version: '2.1.4', status: 'failed', branch: 'feat/gamma', trigger_by: 'ou_self', created_at: iso(25 * min) },
        // Same-timestamp and non-success later builds do not supersede.
        { version: '2.2.1', status: 'failed', branch: 'feat/delta', trigger_by: 'ou_self', created_at: iso(30 * min) },
        { version: '2.2.2', status: 'succeeded', branch: 'feat/delta', trigger_by: 'ou_self', created_at: iso(30 * min) },
        { version: '2.2.3', status: 'running', branch: 'feat/delta', trigger_by: 'ou_self', created_at: iso(35 * min) },
        { version: '2.2.4', status: 'cancelled', branch: 'feat/delta', trigger_by: 'ou_self', created_at: iso(40 * min) },
        // Missing branch cannot be superseded even by a later branchless success.
        { version: '2.3.1', status: 'failed', trigger_by: 'ou_self', created_at: iso(0) },
        { version: '2.3.2', status: 'succeeded', trigger_by: 'ou_self', created_at: iso(45 * min) },
        // Other user's unsuperseded failure is released (exact duplicate collapses cleanly).
        { version: '2.4.1', status: 'failed', branch: 'feat/other', trigger_by: 'ou_other', created_at: iso(50 * min) },
        { version: '2.4.1', status: 'failed', branch: 'feat/other', trigger_by: 'ou_other', created_at: iso(50 * min) },
      ],
    },
  }))

  const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, run)
  const items = await adapter.discover('versions')
  assert.equal(items.length, 13)
  const byVersion = new Map(items.map(item => [String(item.fields.version), item]))

  const branchAFail = byVersion.get('2.0.1')!
  assert.ok(branchAFail.status === 'ok')
  assert.equal(branchAFail.fields.superseded, false)
  assert.equal(branchAFail.fields.supersededByKey, undefined)
  assert.equal(branchAFail.fields.waitingOn, 'me')
  assert.equal(adapter.responsibility(branchAFail)?.phase, 'pending_me')

  const olderGammaFail = byVersion.get('2.1.1')!
  assert.equal(olderGammaFail.fields.supersededByVersion, '2.1.3')
  assert.equal(olderGammaFail.fields.supersededByKey, scmVersionKey(ugflowRepo, '2.1.3'))
  assert.equal(olderGammaFail.fields.supersededAt, baseMs + 17 * min)
  assert.equal(adapter.responsibility(olderGammaFail)?.phase, 'done')

  const newerGammaFail = byVersion.get('2.1.4')!
  assert.equal(newerGammaFail.fields.superseded, false)
  assert.equal(adapter.responsibility(newerGammaFail)?.phase, 'pending_me')

  assert.equal(adapter.responsibility(byVersion.get('2.2.1')!)?.phase, 'pending_me')
  assert.equal(adapter.responsibility(byVersion.get('2.2.2')!)?.phase, 'done')
  assert.equal(adapter.responsibility(byVersion.get('2.2.3')!)?.phase, 'waiting_other')
  assert.equal(byVersion.get('2.2.4')!.fields.status, 'canceled')
  assert.equal(adapter.responsibility(byVersion.get('2.2.4')!)?.phase, 'done')
  assert.equal(adapter.responsibility(byVersion.get('2.3.1')!)?.phase, 'pending_me')
  assert.equal(adapter.responsibility(byVersion.get('2.4.1')!)?.phase, 'released')

  const errObs: Observation = {
    status: 'error',
    entityKey: scmVersionKey(ugflowRepo, '2.0.1'),
    entityType: scmEntityType,
    observedAt: clock.now().toISOString(),
    source: { capability: scmCapabilityName, command: 'versions', args: [ugflowRepo] },
    freshness: { maxAgeSec: 180, swrSec: 90, sieSec: scmSieSec },
    fields: {},
    error: { kind: 'timeout', message: 'SCM query timed out' },
  }
  assert.equal(adapter.responsibility(errObs), null)
  assert.equal(adapter.responsibility({ ...branchAFail, entityType: 'other.type' }), null)
})

it('applies 3-minute active freshness with backoff and immutable terminal freshness', async () => {
  const clock = new VirtualClock(baseMs + 30 * min)
  const { run } = recordingRunner(() => okJson({
    ok: true,
    data: [
      { version: 'a-1', status: 'running', trigger_by: 'ou_self', created_at: Math.floor(baseMs / 1000) },
      { version: 'a-2', status: 'pending', trigger_by: 'ou_self', created_at: String(baseMs + 1000) },
      { version: 'a-3', status: 'building', trigger_by: 'ou_self', created_at: '2026-12-03T18:01:00+08:00' },
      { version: 'a-4', status: 'queued', trigger_by: 'ou_self', created_at: baseMs + 2 * min, finished_at: 0 },
      { version: 't-1', status: 'success', trigger_by: 'ou_self', created_at: iso(0) },
      { version: 't-2', status: 'succeeded', trigger_by: 'ou_self', created_at: iso(min) },
      { version: 't-3', status: 'failed', trigger_by: 'ou_self', created_at: iso(2 * min) },
      { version: 't-4', status: 'canceled', trigger_by: 'ou_self', created_at: iso(3 * min) },
    ],
  }))
  const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, run)
  const items = await adapter.discover('versions')

  for (const version of ['a-1', 'a-2', 'a-3', 'a-4']) {
    const item = items.find(entry => entry.fields.version === version)
    assert.ok(item)
    assert.equal(item.fields.lifecycle, 'active')
    assert.equal(item.fields.status, 'running')
    assert.deepEqual(item.freshness, { maxAgeSec: runningMaxAgeSec, swrSec: 90, sieSec: scmSieSec })
    assert.equal(adapter.responsibility(item)?.phase, 'waiting_other')
  }
  for (const version of ['t-1', 't-2', 't-3', 't-4']) {
    const item = items.find(entry => entry.fields.version === version)
    assert.ok(item)
    assert.equal(item.fields.lifecycle, 'terminal')
    assert.deepEqual(item.freshness, { maxAgeSec: terminalMaxAgeSec, swrSec: 0, sieSec: scmSieSec })
  }

  assert.equal(nextRunningPollSec(0), 180)
  assert.equal(nextRunningPollSec(-3), 180)
  assert.equal(nextRunningPollSec(Number.NaN), 180)
  assert.equal(nextRunningPollSec(1), 180)
  assert.equal(nextRunningPollSec(2), 360)
  assert.equal(nextRunningPollSec(3), 720)
  assert.equal(nextRunningPollSec(4), 1_440)
  assert.equal(nextRunningPollSec(5), maxRunningPollSec)
  assert.equal(nextRunningPollSec(1_000), maxRunningPollSec)
  assert.equal(nextRunningPollSec(Infinity), maxRunningPollSec)
})

it('doubles per-repository poll interval on timeout up to cap and resets on success', async () => {
  const clock = new VirtualClock(baseMs)
  const otherRepo = 'growth/ugflow/gateway'
  const outcomes = new Map<string, Result>([
    [ugflowRepo, { exitCode: 124, stdout: '', stderr: 'CLI timeout secret-host-1' }],
    [otherRepo, okJson({ versions: null })],
  ])
  const { run } = recordingRunner(repo => outcomes.get(repo)!)
  const adapter = new ScmAdapter({ repositories: [ugflowRepo, otherRepo], selfIds }, clock, run)

  assert.equal(adapter.repoIntervalSec(ugflowRepo), 1_800)
  assert.equal(adapter.repoIntervalSec(otherRepo), 1_800)

  await expectError(() => adapter.get(scmVersionKey(ugflowRepo, '1.0.0')), 'timeout', { secret: 'secret-host-1' })
  assert.equal(adapter.repoIntervalSec(ugflowRepo), 3_600)
  assert.equal(adapter.repoIntervalSec(otherRepo), 1_800)

  // HTTP 504 JSON envelope with exit 0 also classifies as timeout and backs off.
  outcomes.set(ugflowRepo, okJson({ status: 'error', error: { status_code: 504, message: 'secret-504' } }))
  await expectError(() => adapter.discover('versions'), 'timeout', { secret: 'secret-504' })
  assert.equal(adapter.repoIntervalSec(ugflowRepo), scmMaxRepoIntervalSec)

  // Further timeouts stay capped at maxRepoIntervalSec (7200).
  await expectError(() => adapter.discover('versions'), 'timeout')
  assert.equal(adapter.repoIntervalSec(ugflowRepo), scmMaxRepoIntervalSec)

  // Non-timeout error does not alter current interval.
  outcomes.set(ugflowRepo, { exitCode: 1, stdout: '', stderr: 'missing_scope secret-token' })
  await expectError(() => adapter.discover('versions'), 'auth_missing_scope', {
    secret: 'secret-token',
    scope: scmReadScope,
  })
  assert.equal(adapter.repoIntervalSec(ugflowRepo), scmMaxRepoIntervalSec)

  // Success resets interval back to base 1800s and accepts Go null slice as empty list.
  outcomes.set(ugflowRepo, okJson({ status: 'success', data: { versions: null } }))
  assert.deepEqual(await adapter.discover('versions'), [])
  assert.equal(adapter.repoIntervalSec(ugflowRepo), 1_800)
})

it('supports single-entity get for static and watched repos and rejects absent, expired, or unconfigured keys', async () => {
  const clock = new VirtualClock(baseMs + 30 * min)
  const watchedRepo = 'growth/ugflow/worker'
  const { calls, run } = recordingRunner(repo => okJson({
    status: 'success',
    data: {
      versions: repo === ugflowRepo
        ? [
            { version: '3.0.1', status: 'failed', branch: 'main', trigger_by: 'ou_self', created_at: iso(0) },
            { version: '3.0.2', status: 'succeeded', branch: 'main', trigger_by: 'ou_self', created_at: iso(10 * min) },
          ]
        : [{ version: '0.1.0+build.4', status: 'running', branch: 'dev', trigger_by: 'ou_self', created_at: iso(5 * min) }],
    },
  }))

  const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, run)

  const found = observationSchema.parse(await adapter.get(scmVersionKey(ugflowRepo, '3.0.1')))
  assert.equal(found.fields.supersededByVersion, '3.0.2')
  assert.equal(found.fields.supersededByKey, scmVersionKey(ugflowRepo, '3.0.2'))

  await expectError(() => adapter.get(scmVersionKey(ugflowRepo, '9.9.9')), 'not_found')

  const beforeUnconfigured = calls.length
  await expectError(() => adapter.get(scmVersionKey(watchedRepo, '0.1.0+build.4')), 'not_found')
  await expectError(() => adapter.get('ref:bytedance/scm/entity/growth%2fugflow%2fplatform%403.0.1'), 'not_found')
  await expectError(() => adapter.get('ref:bytedance/codebase/entity/growth%2Fugflow%2Fplatform!1'), 'not_found')
  await expectError(() => adapter.get('not-a-ref'), 'not_found')
  assert.equal(calls.length, beforeUnconfigured)

  adapter.watchRepository(watchedRepo)
  const watchedObs = await adapter.get(scmVersionKey(watchedRepo, '0.1.0+build.4'))
  assert.equal(watchedObs.fields.version, '0.1.0+build.4')
  assert.equal(watchedObs.freshness.maxAgeSec, 180)

  await clock.advanceBy(watchedRepoTtlMs)
  const beforeExpired = calls.length
  await expectError(() => adapter.get(scmVersionKey(watchedRepo, '0.1.0+build.4')), 'not_found')
  assert.equal(calls.length, beforeExpired)
})

it('classifies all four ObservationError kinds without leaking raw CLI output', async () => {
  const clock = new VirtualClock(baseMs)
  const secret = 'TOP_SECRET_RAW_CLI_DIAGNOSTIC_TOKEN'
  const cases: { label: string, result?: Result, throws?: boolean, kind: ObservationError['kind'], scope?: string }[] = [
    {
      label: 'missing scope envelope',
      result: { exitCode: 1, stdout: JSON.stringify({ ok: false, error: { subtype: 'missing_scope', missing_scopes: ['other:scope'], message: secret } }), stderr: '' },
      kind: 'auth_missing_scope',
      scope: scmReadScope,
    },
    {
      label: 'http 403 error envelope on exit 0',
      result: okJson({ status: 'error', error: { status_code: 403, message: secret } }),
      kind: 'auth_missing_scope',
      scope: scmReadScope,
    },
    {
      label: 'not found stderr text',
      result: { exitCode: 1, stdout: '', stderr: `ErrRepoNotFound: ${secret}` },
      kind: 'not_found',
    },
    {
      label: 'not found json 404',
      result: { exitCode: 2, stdout: JSON.stringify({ status: 'error', error: { status_code: 404, message: secret } }), stderr: '' },
      kind: 'not_found',
    },
    {
      label: 'timeout exit code 124',
      result: { exitCode: 124, stdout: secret, stderr: `CLI timeout ${secret}` },
      kind: 'timeout',
    },
    {
      label: 'timeout stderr text',
      result: { exitCode: 1, stdout: '', stderr: `DEADLINE_EXCEEDED: ${secret}` },
      kind: 'timeout',
    },
    {
      label: 'overflow exit code 125',
      result: { exitCode: 125, stdout: '', stderr: `CLI response too large ${secret}` },
      kind: 'unavailable',
    },
    {
      label: 'spawn failure exit code 127',
      result: { exitCode: 127, stdout: '', stderr: `ENOENT ${secret}` },
      kind: 'unavailable',
    },
    {
      label: 'malformed json stdout',
      result: { exitCode: 0, stdout: `{broken ${secret}`, stderr: '' },
      kind: 'unavailable',
    },
    {
      label: 'unrecognized build status',
      result: okJson({ versions: [{ version: '1.0.0', status: `mystery_${secret}`, created_at: iso(0) }] }),
      kind: 'unavailable',
    },
    {
      label: 'mismatched row repository',
      result: okJson({ versions: [{ repo: 'other/repo', version: '1.0.0', status: 'failed', created_at: iso(0) }] }),
      kind: 'unavailable',
    },
    {
      label: 'conflicting duplicate version rows',
      result: okJson({
        versions: [
          { version: '1.0.0', status: 'failed', created_at: iso(0) },
          { version: '1.0.0', status: 'succeeded', created_at: iso(0) },
        ],
      }),
      kind: 'unavailable',
    },
    {
      label: 'thrown runner exception',
      throws: true,
      kind: 'unavailable',
    },
  ]

  for (const entry of cases) {
    const { run } = recordingRunner(() => {
      if (entry.throws) throw new Error(`boom ${secret}`)
      return entry.result!
    })
    const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, run)
    await expectError(() => adapter.discover('versions'), entry.kind, { secret, scope: entry.scope })
  }

  const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds }, clock, async () => okJson({ versions: [] }))
  await expectError(() => adapter.discover('unknown_query'), 'unavailable')
})

it('registers cleanly with Capabilities and records canonical observations', async () => {
  const clock = new VirtualClock(baseMs + 30 * min)
  const store = new Store(':memory:')
  const { run } = recordingRunner(() => okJson({
    status: 'success',
    data: {
      versions: [
        { version: '4.0.0', status: 'failed', branch: 'main', trigger_by: 'ou_self', created_at: iso(0) },
      ],
    },
  }))
  const adapter = new ScmAdapter({ repositories: [ugflowRepo], selfIds, project: 'UGFlow' }, clock, run)
  const caps = new Capabilities([adapter], clock, store, () => {})
  try {
    await caps.start()
    const key = scmVersionKey(ugflowRepo, '4.0.0')
    const entity = await caps.entity(key)
    assert.ok(entity)
    assert.equal(entity.entityKey, key)
    assert.equal(entity.entityType, scmEntityType)
    assert.equal(entity.freshness, 'FRESH')
    assert.equal(entity.fields.project, 'UGFlow')
    assert.equal(entity.fields.superseded, false)
  } finally {
    await caps.stop()
    store.close()
  }
})
