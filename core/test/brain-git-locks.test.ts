import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { BrainGitLocks, MemFS } from '../knowledge/memfs.ts'
import { runMemfsGit } from '../knowledge/memfs-guards.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { fixtureDocument } from './document-fixture.ts'

function temporaryDirectory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'brain-git-lock-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('aliases share one Git critical section before initialization and unrelated brains proceed', async t => {
  const dir = temporaryDirectory(t)
  const base = join(dir, 'actual'), alias = join(dir, 'alias')
  mkdirSync(base)
  symlinkSync(base, alias)
  const first = new MemFS(base), second = new MemFS(alias)
  const held = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const operation = first.gitLocks.run('work', async () => { held.resolve(); await finish.promise }, first.workBrainDir)
  await held.promise
  try {
    assert.throws(() => second.ensureInitialized('work'), /Git repository is busy/)
    assert.equal(existsSync(second.workBrainDir), false)
    const privateWrite = await second.writeAndCommitAsync({ brain: 'private', relPath: 'p.md', content: 'independent' })
    assert.match(privateWrite.commitSha, /^[a-f\d]{40}$/)
  } finally { finish.resolve(); await operation }
  const result = await second.writeAndCommitAsync({ brain: 'work', relPath: 'w.md', content: 'shared' })
  assert.match(result.commitSha, /^[a-f\d]{40}$/)
  const files = execFileSync('git', ['-C', first.workBrainDir, 'ls-files'], { encoding: 'utf8' })
  assert.doesNotMatch(files, /sqlite|\.lock/)
})

test('an exited process releases its SQLite lease for a separately located Git directory', async t => {
  const dir = temporaryDirectory(t), repo = join(dir, 'work-brain'), admin = join(dir, 'git-admin')
  execFileSync('git', ['init', '-q', '-b', 'main', '--separate-git-dir', admin, repo])
  const alias = join(dir, 'other-checkout')
  mkdirSync(alias)
  writeFileSync(join(alias, '.git'), 'gitdir: ' + admin + '\n')
  const target = new URL('../knowledge/memfs-guards.ts', import.meta.url).href
  const script = [
    'const {BrainGitLocks} = await import(process.argv[1])',
    "await new BrainGitLocks().run('work', async () => { process.stdout.write('ready'); await new Promise(r => setInterval(r, 60_000)) }, process.argv[2])",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, target, repo], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill() })
  const exited = once(child, 'exit')
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Lock holder exited before acquisition') })])
  assert.throws(() => new BrainGitLocks().runSync(alias, () => {}), /Git repository is busy/)
  child.kill('SIGKILL')
  await exited
  const memfs = new MemFS(dir)
  memfs.ensureInitialized('work')
  assert.equal(existsSync(join(admin, 'hooks', 'pre-commit')), true)
  assert.equal(new BrainGitLocks().runSync(alias, () => 'acquired'), 'acquired')
})

test('independent knowledge stores commit to shared Git history and close cancels a queued commit', async t => {
  const dir = temporaryDirectory(t)
  const first = new DualBrainKB({ baseDir: dir }), second = new DualBrainKB({ baseDir: dir })
  t.after(() => first.close())
  t.after(() => second.close())
  await Promise.all([first.init(), second.init()])
  await Promise.all([first.writePage({ brain: 'work', slug: 'one', compiledTruth: 'one' }),
    second.writePage({ brain: 'work', slug: 'two', compiledTruth: 'two' })])
  await Promise.all([first.flushBrainWrites(), second.flushBrainWrites()])
  const git = (...args: string[]) => execFileSync('git', ['-C', first.workBrainDir, ...args], { encoding: 'utf8' }).trim()
  for (const slug of ['one', 'two']) assert.equal(git('log', '-1', '--format=%s', '--', slug + '.md'), 'kb(work): update ' + slug)
  const head = git('rev-parse', 'HEAD')
  await first.memfs.gitLocks.run('work', async () => {
    await second.writePage({ brain: 'work', slug: 'queued', compiledTruth: 'closed' })
    second.close()
    await second.flushBrainWrites()
  }, first.workBrainDir)
  assert.equal(git('rev-parse', 'HEAD'), head)
})

test('a read-only project document can be read while the repository writer is busy', async t => {
  const fixture = fixtureDocument(t, 4)
  chmodSync(fixture.repository, 0o555)
  try {
    await new BrainGitLocks().run('work', async () => {
      const snapshots = []
      for await (const snapshot of fixture.source.read(null)) snapshots.push(snapshot)
      assert.equal(snapshots.length, 1)
    }, fixture.repository)
  } finally { chmodSync(fixture.repository, 0o700) }
})

test('a new memory repository checks staged content even with spaces or unstaged edits',t=>{
  const mem = new MemFS(temporaryDirectory(t))
  mem.ensureInitialized('work')
  const cwd = mem.workBrainDir
  const git = (...args:string[])=>runMemfsGit(cwd,args)
  const file = 'pages/one note.md'
  const stage = (text:string)=>{writeFileSync(join(cwd,file),text);git('add','--',file)}
  stage('sensitivity: l4\n')
  writeFileSync(join(cwd,file),'public text')
  assert.throws(()=>git('commit','-m','unsafe'),/MemFS Pre-Commit Blocked/)
  stage('好'.repeat(20_001))
  assert.throws(()=>git('commit','-m','long'),/MemFS Pre-Commit Blocked/)
  stage('a short note')
  git('commit','-m','accepted')
})
