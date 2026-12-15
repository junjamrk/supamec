import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { readWorkspaceSourceFile } from '../adapters/workspace-source.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { formatRef, parseRef, refSchema } from '../domain.ts'
import { defaultWorktreePreparer } from '../harness/types.ts'
import { Store } from '../storage/store.ts'
import { WorkspaceContextManager } from '../workspace/context-manager.ts'
import { runIsolatedGit } from '../workspace/isolated-git.ts'
import { migrateWorktreesRoot, migratedWorktreePath } from '../workspace/worktree-migration.ts'
import { diffWorktree, prepareWorktree } from '../workspace/worktree-manager.ts'

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mec-worktree-migration-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repository')
  mkdirSync(repo)
  runIsolatedGit(repo, ['init', '-b', 'main'])
  runIsolatedGit(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'initial commit'])
  return { dir, repo, oldRoot: join(dir, '.aiu-worktrees'), root: join(dir, '.mec-worktrees') }
}

it('startup migrates both preparer layouts, preserves dirty Git worktrees, and resolves historical SQLite session paths', t => {
  const { dir, repo, oldRoot, root } = fixture(t)
  const prior = join(oldRoot, 'run', 'session')
  const moved = join(root, 'run', 'session')
  runIsolatedGit(repo, ['worktree', 'add', '-b', 'existing', prior])
  writeFileSync(join(prior, 'dirty.txt'), 'uncommitted')
  const fallback = join(oldRoot, 'run', 'unborn')
  mkdirSync(fallback)
  writeFileSync(join(fallback, 'note'), 'preserved')
  const store = new Store(join(dir, 'history.sqlite'))
  t.after(() => store.close())
  const run = store.harness.createRun({ owner: 'owner', title: 'historical run' })
  const session = store.harness.createSession({
    runId: run.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw',
    bootEpoch: 'boot', cwd: prior, worktreePath: prior,
  })
  const stateFilePath = join(dir, 'active-workspace.json')
  writeFileSync(stateFilePath, JSON.stringify({ activeWorkspaceRoot: prior }))
  const restored = new WorkspaceContextManager({ stateFilePath })
  t.after(() => restored.close())
  assert.equal(restored.getActiveWorkspaceRoot(), moved)
  assert.equal(existsSync(oldRoot), false)
  assert.equal(readFileSync(join(root, 'run', 'unborn', 'note'), 'utf8'), 'preserved')
  assert.equal(readFileSync(join(moved, 'dirty.txt'), 'utf8'), 'uncommitted')
  assert.ok(runIsolatedGit(repo, ['worktree', 'list', '--porcelain']).includes('worktree ' + moved + '\n'))
  assert.equal(runIsolatedGit(moved, ['branch', '--show-current']).trim(), 'existing')
  assert.equal(diffWorktree(prior).worktreePath, moved)
  assert.equal(store.harness.getSession(session.sessionId)?.worktreePath, moved)
  assert.equal(store.harness.getSession(session.sessionId)?.cwd, moved)
  assert.equal(store.rawDb.prepare('SELECT worktree_path FROM sessions WHERE session_id=?').get(session.sessionId)?.worktree_path, prior)
  assert.equal(migrateWorktreesRoot(repo), root)
  assert.equal(prepareWorktree({ repoDir: repo, runId: 'run2', sessionId: 'one' }).worktreePath, join(root, 'run2', 'one'))
  const wt = defaultWorktreePreparer({ repoCwd: repo, runId: 'run2', sessionId: 'two' })
  assert.equal(wt.worktreePath, join(root, 'run2', 'two'))
  assert.equal(wt.usedGitWorktree, true)
})

for (const selection of ['runtime', 'knowledge']) {
  it(`restarts the daemon from an unchanged legacy ${selection} config and reads all migrated source roots`, async t => {
    const { dir, repo, oldRoot, root } = fixture(t)
    const prior = join(oldRoot, 'run', 'workspace')
    const source = join(oldRoot, 'run', 'docs')
    const moved = join(root, 'run', 'workspace')
    const movedDocs = join(root, 'run', 'docs')
    runIsolatedGit(repo, ['worktree', 'add', '-b', 'workspace', prior])
    runIsolatedGit(repo, ['worktree', 'add', '-b', 'docs', source])
    writeFileSync(join(source, 'note.txt'), 'historical evidence')
    const configPath = join(selection === 'runtime' ? prior : dir, 'original.json')
    const config = JSON.stringify({
      profile: 'minimal', stateDir: join(dir, 'state'), apiPort: 0, packs: { enabled: [] },
      runtime: { ...(selection === 'runtime' ? { workspaceDir: prior } : {}), watchWorkspace: false },
      knowledge: { allowedRoots: [prior, source] },
    })
    writeFileSync(configPath, config)
    for (let boot = 0; boot < 2; boot += 1) {
      const daemon = createSuperAgentDaemon({ configPath, packs: [], connectors: {}, token: 'test-local-daemon-token' })
      await daemon.start()
      try {
        assert.equal(daemon.workspaceContextManager().getActiveWorkspaceRoot(), moved)
        assert.equal(daemon.config.runtime.workspaceDir, selection === 'runtime' ? moved : undefined)
        assert.deepEqual(daemon.config.knowledge.allowedRoots, [moved, movedDocs])
        assert.equal(readWorkspaceSourceFile('note.txt', daemon.config.knowledge.allowedRoots)?.content, 'historical evidence')
        assert.equal(readWorkspaceSourceFile(join(source, 'note.txt'), daemon.config.knowledge.allowedRoots)?.realPath, join(movedDocs, 'note.txt'))
        assert.equal(existsSync(oldRoot), false)
        assert.equal(readFileSync(migratedWorktreePath(configPath), 'utf8'), config)
      } finally {
        await daemon.stop()
      }
    }
  })
}

it('rejects a legacy read grant when an unmarked current root contains unrelated files', t => {
  const { dir, repo, oldRoot, root } = fixture(t)
  const intended = join(oldRoot, 'run', 'docs')
  const unrelated = join(root, 'run', 'docs')
  mkdirSync(unrelated, { recursive: true })
  writeFileSync(join(unrelated, 'private-note.txt'), 'unrelated')
  assert.throws(() => createSuperAgentDaemon({
    profile: 'minimal', packs: [], token: 'local-fixture-token',
    config: {
      stateDir: join(dir, 'state'), runtime: { workspaceDir: repo }, knowledge: { allowedRoots: [intended] },
    },
  }), /Cannot verify migration of configured worktree path/)
  assert.equal(existsSync(oldRoot), false)
  assert.equal(readWorkspaceSourceFile(join(unrelated, 'private-note.txt'), [intended]), null)
  assert.equal(readFileSync(join(unrelated, 'private-note.txt'), 'utf8'), 'unrelated')
})

it('recovers Git administrative links when an unavailable main repository returns after rename', t => {
  const { dir, repo, oldRoot, root } = fixture(t)
  const prior = join(oldRoot, 'run', 'session')
  runIsolatedGit(repo, ['worktree', 'add', '-b', 'existing', prior])
  const unavailable = join(dir, 'unavailable')
  renameSync(repo, unavailable)
  assert.equal(migrateWorktreesRoot(repo), root)
  assert.equal(existsSync(oldRoot), false)
  renameSync(unavailable, repo)
  assert.equal(migrateWorktreesRoot(repo), root)
  assert.equal(migratedWorktreePath(prior), join(root, 'run', 'session'))
  assert.ok(runIsolatedGit(repo, ['worktree', 'list', '--porcelain']).includes('worktree ' + join(root, 'run', 'session') + '\n'))
})

it('starts an independent repository sharing a root with an orphaned Git checkout', t => {
  const { dir, repo, oldRoot, root } = fixture(t)
  const orphan = join(oldRoot, 'old-run', 'orphan')
  runIsolatedGit(repo, ['worktree', 'add', '-b', 'orphan', orphan])
  writeFileSync(join(orphan, 'dirty.txt'), 'retained')
  renameSync(repo, join(dir, 'offline'))

  const other = join(dir, 'other-repo')
  mkdirSync(other)
  runIsolatedGit(other, ['init', '-b', 'main'])
  runIsolatedGit(other, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'other repo'])
  const oldLive = join(oldRoot, 'live-run', 'live')
  runIsolatedGit(other, ['worktree', 'add', '-b', 'live', oldLive])
  const manager = new WorkspaceContextManager({ initialWorkspaceRoot: other })
  t.after(() => manager.close())
  assert.equal(manager.getActiveWorkspaceRoot(), other)
  assert.ok(runIsolatedGit(other, ['worktree', 'list', '--porcelain']).includes('worktree ' + join(root, 'live-run', 'live') + '\n'))
  const prepared = prepareWorktree({ repoDir: other, runId: 'next', sessionId: 'new' })
  assert.equal(prepared.worktreePath, join(root, 'next', 'new'))
  assert.equal(readFileSync(join(migratedWorktreePath(orphan), 'dirty.txt'), 'utf8'), 'retained')
})

it('reports an old and new directory collision with both roots intact', t => {
  const { repo, oldRoot, root } = fixture(t)
  for (const dir of [root, oldRoot]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'data'), dir)
  }
  assert.throws(() => defaultWorktreePreparer({ repoCwd: repo, runId: 'r', sessionId: 's' }), /collision/)
  for (const dir of [root, oldRoot]) assert.equal(readFileSync(join(dir, 'data'), 'utf8'), dir)
  assert.equal(migratedWorktreePath(join(oldRoot, 'data')), join(oldRoot, 'data'))
})

it('leaves the Git registration of an unrelated checkout intact when a worktree pointer was copied', t => {
  const { dir, repo, oldRoot } = fixture(t)
  const separate = join(dir, 'separate')
  runIsolatedGit(repo, ['worktree', 'add', '-b', 'already-registered', separate])
  const copied = join(oldRoot, 'run', 'session')
  mkdirSync(copied, { recursive: true })
  copyFileSync(join(separate, '.git'), join(copied, '.git'))
  migrateWorktreesRoot(repo)
  assert.ok(runIsolatedGit(repo, ['worktree', 'list', '--porcelain']).includes('worktree ' + separate + '\n'))
})

it('decodes persisted internal refs canonically while preserving candidate identity and revision history', t => {
  const legacy = 'ref:aiu/knowledge/entity/a%2Fb'
  const canonical = 'ref:mec/knowledge/entity/a%2Fb'
  const legacyStream = 'ref:aiu/knowledge/conversation/a'
  assert.equal(parseRef(legacy).platform, 'mec')
  assert.equal(refSchema.parse(legacy), legacy)
  assert.equal(formatRef(parseRef(legacy)), canonical)
  assert.equal(formatRef({ ...parseRef(legacy), platform: 'aiu' }), canonical)
  const store = new Store(':memory:')
  t.after(() => store.close())
  const record = {
    owner: 'owner', project: 'a', sourceKind: 'knowledge_conflict' as const, tier: 'L3' as const,
    stream: legacyStream, entityKey: legacy, title: 'conflict', template: null, sender: null,
    anchor: null, quote: '', reason: '', confidence: 'high' as const, urgency: 'soon' as const,
    dueAt: null, evidence: [], occurredAt: '2026-12-01T00:00:00Z', updatedAt: 1,
  }
  const original = store.funnel.upsertCandidate(record)
  store.funnel.bumpContextRev('owner', legacy, 'one', 1)
  const updated = store.funnel.upsertCandidate({ ...record, entityKey: canonical, stream: formatRef(parseRef(legacyStream)), updatedAt: 2 })
  assert.equal(updated.id, original.id)
  assert.equal(updated.stream, legacyStream)
  assert.equal(updated.entityKey, legacy)
  assert.equal(store.funnel.markCandidateDoneByEntity('owner', canonical, 3), 1)
  assert.equal(store.funnel.listCandidates('owner').length, 1)
  assert.equal(store.funnel.getContextRev('owner', canonical), 1)
  assert.equal(store.funnel.bumpContextRev('owner', canonical, 'two', 2), 2)
  assert.deepEqual(store.rawDb.prepare('SELECT scope_key FROM entity_context_rev').all().map(row => row.scope_key), [legacy])
})
