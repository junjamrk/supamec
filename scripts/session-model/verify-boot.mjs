import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'

await withDemo([], async ({ api, workspace, rows, root }) => {
  const { spec } = await api('harness/specs/demo-analyst', 'PATCH', { defaultCwd: null })
  assert.equal(spec.defaultCwd, null)
  const { run } = await api('harness/runs', 'POST', { title: 'Blank workspace' })
  const path = `harness/runs/${run.runId}/agents`
  const body = { specId: spec.specId, source: 'owner_ui' }
  const { session } = await api(path, 'POST', { ...body, autoStart: false })
  console.log('blank workspace:', basename(session.cwd), 'expected:', basename(workspace))
  assert.equal(session.cwd, workspace)
  const { session: active } = await api(path, 'POST', { ...body, autoStart: true, prompt: 'boot-check' })
  await until(() => rows(`SELECT cwd FROM sessions WHERE session_id=? AND state='waiting'
    AND summary LIKE '%Fixture completed:%boot-check%'`, active.sessionId)[0]?.cwd === workspace, 'local ACP reply')
  console.log('local ACP reply: ok')

  const other = mkdtempSync(join(root, 'chosen-'))
  await api('workspace/active', 'PUT', { workspaceRoot: other })
  const paused = async overrides => (await api(path, 'POST', { ...body, autoStart: false, ...overrides })).session
  assert.equal((await paused()).cwd, other)
  assert.equal((await paused({ specId: 'demo-engineer' })).cwd, workspace)
  assert.equal((await paused({ specId: 'demo-engineer', cwd: other })).cwd, other)
  console.log('active workspace, spec and request precedence: ok')
})

// The remaining checks run in memory with no executable adapters or Git subprocesses.
registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
  childProcess[key] = () => assert.fail('Unexpected subprocess')
}
Socket.prototype.connect = () => assert.fail('Unexpected network connection')
syncBuiltinESMExports()
const { HarnessEngine } = await import('../../core/harness/engine.ts')
const { Store } = await import('../../core/storage/store.ts')
const { productSessionId } = await import('../../core/sessions/memory.ts')
const { sessionId } = await import('../../core/sessions/model.ts')
const { runAssistantTask } = await import('../../core/proactivity/assistant-task.ts')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'boot-')))
const stateDir = join(root, 'state')
const workspace = join(stateDir, 'workspace')
const bundle = join(root, 'Demo.app/Contents/Resources/core-runtime/app')
const repo = join(root, 'repo')
const linked = join(root, 'linked')
const unrelated = join(root, 'private')
for (const path of [workspace, bundle, join(repo, '.git'), linked, unrelated]) mkdirSync(path, { recursive: true })
writeFileSync(join(bundle, 'package.json'), '{}')
writeFileSync(join(linked, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n')
symlinkSync(bundle, join(root, 'alias'))
symlinkSync(repo, join(root, 'home-alias'))
const initial = readdirSync(root, { recursive: true }).sort()
const original = process.cwd()
const store = new Store(':memory:')
const owner = 'workspace-owner'

async function verifyWorkspace() {
  let selected = workspace
  const probes = []
  const options = {
    store: store.harness, workspace: { owner, stateDir, root: () => selected },
    mcpDbPath: join(stateDir, 'core.sqlite'), maxConcurrentSessions: 30,
    runtimeRegistry: new Map([['acp:local', {
      async probe({ cwd }) {
        probes.push(cwd)
        selected = repo
        return { available: true, canaryPassed: true }
      },
    }]]),
    modelPort: {
      model: 'fixture',
      async turn() {
        const usage = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }
        return { model: 'fixture', text: 'local result', toolCalls: [], usage, latencyMs: 0 }
      },
    },
  }
  const prepare = mode => ({ repoCwd, sessionId }) => ({
    worktreePath: join(repoCwd, mode, sessionId), usedGitWorktree: mode === 'worktree',
  })
  const harness = new HarnessEngine({
    ...options, worktreePreparer: prepare('worktree'), remoteWorkspacePreparer: prepare('remote'),
  })
  using cleanup = new DisposableStack()
  cleanup.defer(() => {
    process.chdir(original)
    store.close()
  })

  process.chdir(bundle)
  const { run, rootSession } = harness.startRun({ owner, title: 'Coordinator', rootSession: {} })
  assert.equal(rootSession.cwd, workspace)
  const input = { runId: run.runId, source: 'owner_ui', mode: 'single', autoStart: false }
  const spawn = async overrides => (await harness.spawn({ ...input, ...overrides })).sessions[0]
  assert.equal((await spawn({ runtimeId: 'acp:local' })).cwd, workspace)
  assert.deepEqual(probes, [workspace])
  assert.equal((await spawn({ parentSessionId: rootSession.sessionId })).cwd, workspace)
  assert.equal((await spawn()).cwd, repo)
  const denied = { code: 'sandbox_violation' }
  await assert.rejects(spawn({ cwd: join(root, 'alias'), workspaceMode: 'worktree' }), denied)
  await assert.rejects(spawn({ cwd: stateDir, runtimeId: 'acp:local' }), denied)
  assert.equal(probes.length, 1)
  const foreign = harness.startRun({ owner: 'other', title: 'Other owner' }).run
  await assert.rejects(spawn({ runId: foreign.runId }), denied)
  selected = workspace
  for (const cwd of [unrelated, repo, linked]) {
    process.chdir(cwd)
    assert.equal((await spawn()).cwd, cwd === unrelated ? workspace : cwd)
  }
  process.chdir(repo)
  selected = linked
  assert.equal((await spawn()).cwd, linked)
  selected = workspace
  const home = process.env.HOME
  try {
    process.env.HOME = join(root, 'home-alias')
    assert.equal((await spawn()).cwd, workspace)
  } finally {
    process.env.HOME = home
  }
  process.chdir(bundle)
  for (const workspaceMode of ['worktree', 'remote']) {
    const { sessions } = await harness.spawn({
      ...input, workspaceMode, mode: 'tasks', tasks: [{ title: 'A' }, { title: 'B' }],
    })
    assert.equal(sessions.length, 2)
    for (const session of sessions) {
      assert.equal(session.cwd, join(workspace, workspaceMode, session.sessionId))
      assert.equal(session.worktreePath, session.cwd)
    }
  }
  await assert.rejects(new HarnessEngine(options).spawn({ ...input, workspaceMode: 'remote' }), denied)
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), initial)
  console.log('bundle, CLI, parent, owner, protected paths, read-only probe and task preparers: ok')

  const spec = harness.defineAgent({
    owner, specId: 'local', name: 'Local', role: 'worker', runtimeId: 'internal', model: 'fixture',
    maxSensitivity: 'normal', sandboxTier: 'seatbelt_ro', systemPrompt: '', tools: [], defaultCwd: '  ',
  })
  const id = sessionId({ scenario: 'core', kind: 'assistant', key: [spec.specId] })
  const worker = await spawn({ agentSpecId: spec.specId, cwd: ' ' })
  assert.equal(worker.cwd, workspace)
  assert.equal(productSessionId(store.harness, worker), id)
  const task = {
    owner, title: 'Local task', agentSpecId: spec.specId, routineId: 'fixture', createdAt: 1,
    lastOccurrenceKey: 'first', plan: { origin: 'owner', runsIn: { kind: 'session', sessionId: id } },
  }
  const target = { kind: 'assistant', id, owner, specId: spec.specId }
  assert.equal(await runAssistantTask(harness, task, target, 'First'), 'local result')
  const taskRun = store.harness.listRuns({ owner }).find(row => row.originRef === id)
  target.runIds = [taskRun.runId]
  assert.equal(await runAssistantTask(harness, { ...task, lastOccurrenceKey: 'next' }, target, 'Next'), 'local result')
  assert.deepEqual(store.harness.listSessions({ runId: taskRun.runId }).map(row => row.cwd), [workspace])
  selected = repo
  await assert.rejects(runAssistantTask(harness, task, target, 'Different workspace'), /Assistant task unavailable/)
  console.log('assistant memory and task continuation: ok')
}

await verifyWorkspace()
