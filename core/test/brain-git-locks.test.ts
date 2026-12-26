import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { BrainGitLocks, MemFS } from '../knowledge/memfs.ts'
import { runMemfsGit } from '../knowledge/memfs-guards.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'

function temporaryDirectory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'brain-git-lock-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('a process killed while it holds the brain does not lock it for good', async t => {
  const dir = temporaryDirectory(t), repo = join(dir, 'work-brain')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  const target = new URL('../knowledge/memfs-guards.ts', import.meta.url).href
  const script = [
    'const {BrainGitLocks} = await import(process.argv[1])',
    "await new BrainGitLocks().run('work', async () => { process.stdout.write('ready'); await new Promise(r => setInterval(r, 60_000)) }, process.argv[2])",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, target, repo], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill() })
  const exited = once(child, 'exit')
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Lock holder exited before acquisition') })])
  assert.throws(() => new BrainGitLocks().runSync(repo, () => {}), /Git repository is busy/)
  child.kill('SIGKILL')
  await exited
  assert.equal(new BrainGitLocks().runSync(repo, () => 'acquired'), 'acquired')
})

test('two writers at once both land in the history, and a closed one writes nothing more', async t => {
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

test('git itself refuses to commit a private or oversized page, whatever the working copy says now',t=>{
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
