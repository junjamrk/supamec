import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

describe('AgentSpec Single-Source-of-Truth & 30-Field End-to-End Contract', () => {
  it('M6: enforces AgentSpec.enabled, emits <available_subagents>, and syncs triggers to RoutineScheduler', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'aiu-spec-m6-'))
    const store = new Store(join(dir, 'test.sqlite'))
    t.after(() => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const routines = new RoutineScheduler(db)
    const globalDir = join(dir, 'global-agents')
    mkdirSync(globalDir, { recursive: true })

    writeFileSync(
      join(globalDir, 'enabled-coder.md'),
      `---
specId: enabled-coder
name: Enabled Coder
description: Handles TypeScript bugfixes cleanly
role: coder
runtimeId: internal
workspaceMode: worktree
enabled: true
daily_checkins: true
triggers:
  - kind: cron
    cron: "0 9 * * *"
    prompt: Check CI status
  - kind: event
    event: pull_request.opened
    prompt: Review new PR
---
Always verify with unit tests.
`,
      'utf8',
    )

    writeFileSync(
      join(globalDir, 'disabled-reviewer.md'),
      `---
specId: disabled-reviewer
name: Disabled Reviewer
description: Should not run or appear in catalog
role: reviewer
runtimeId: internal
workspaceMode: inherit
enabled: false
triggers:
  - kind: cron
    cron: "*/30 * * * *"
    prompt: Periodic check
---
Disabled prompt.
`,
      'utf8',
    )

    const sync = new AgentSpecSyncService({
      store: store.harness,
      defaultOwner: OWNER,
      agentsDir: globalDir,
      routineScheduler: routines,
    })
    sync.syncAll()

    // Enabled spec is listed; disabled spec excluded when includeDisabled: false
    const activeSpecs = store.harness.listAgentSpecs(OWNER, { includeDisabled: false })
    assert.equal(activeSpecs.some((s) => s.specId === 'enabled-coder'), true)
    assert.equal(activeSpecs.some((s) => s.specId === 'disabled-reviewer'), false)
    const disabledLoaded = store.harness.getAgentSpec('disabled-reviewer')
    assert.equal(disabledLoaded?.enabled, false)

    // formatAvailableSubagentsPrompt emits compact XML catalog of enabled specs only
    const catalog = sync.formatAvailableSubagentsPrompt(OWNER)
    assert.match(catalog, /<available_subagents>/)
    assert.match(catalog, /enabled-coder \[internal\/worktree\]: Handles TypeScript bugfixes cleanly/)
    assert.doesNotMatch(catalog, /disabled-reviewer/)

    // Triggers & dailyCheckins synced to RoutineScheduler
    const r0 = routines.getRoutine('routine_spec_enabled-coder_0')
    const r1 = routines.getRoutine('routine_spec_enabled-coder_1')
    const rCheckin = routines.getRoutine('routine_spec_enabled-coder_daily_checkin')
    assert.ok(r0)
    assert.equal(r0.kind, 'cron')
    assert.equal(r0.scheduleExpr, '0 9 * * *')
    assert.equal(r0.state, 'active')
    assert.ok(r1)
    assert.equal(r1.kind, 'event')
    assert.equal(r1.match?.eventKind, 'pull_request.opened')
    assert.equal(r1.state, 'active')
    assert.ok(rCheckin)
    assert.equal(rCheckin.kind, 'cron')
    assert.equal(rCheckin.scheduleExpr, '0 9 * * *')
    assert.equal(rCheckin.agentSpecId, 'enabled-coder')
    assert.equal(rCheckin.state, 'active')
    assert.match(String(rCheckin.match?.prompt ?? ''), /Daily check-in/)

    // Disabled spec trigger synced as paused
    const rDisabled = routines.getRoutine('routine_spec_disabled-reviewer_0')
    assert.ok(rDisabled)
    assert.equal(rDisabled.state, 'paused')

    // SessionSpawner rejects spawning disabled spec with spec_disabled (I4)
    const engine = new HarnessEngine({ store: store.harness })
    const { run } = engine.startRun({ owner: OWNER, title: 'Disabled Spec Rejection' })
    await assert.rejects(
      () =>
        engine.spawn({
          runId: run.runId,
          mode: 'single',
          agentSpecId: 'disabled-reviewer',
        }),
      (err: unknown) => err instanceof HarnessPolicyError && err.code === 'spec_disabled' && err.invariant === 'I4',
    )

    // Disabling an active spec pauses its synced routines (including dailyCheckins); toggling daily_checkins off deletes it
    const coderFile = join(globalDir, 'enabled-coder.md')
    const editCoder = (edit: (text: string) => string) => {
      writeFileSync(coderFile, edit(readFileSync(coderFile, 'utf8')))
      sync.syncFileToDb(coderFile)
    }
    editCoder(text => text.replace('enabled: true', 'enabled: false'))
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_0')?.state, 'paused')
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_1')?.state, 'paused')
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_daily_checkin')?.state, 'paused')

    editCoder(text => text.replace('enabled: false', 'enabled: true').replace('daily_checkins: true', 'daily_checkins: false'))
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_daily_checkin'), null)

    assert.equal(sync.deleteSpec('enabled-coder', { soft: true }), true)
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_0'), null)
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_1'), null)
  })
})
