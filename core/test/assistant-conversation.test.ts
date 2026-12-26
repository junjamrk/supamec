import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { staysInOwnWorktree } from '../harness/runner/own-worktree.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

function repository(d: Daemon): string {
  const repo = join(d.workspace, 'repo')
  mkdirSync(repo)
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args])
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'one')
  return repo
}

/** Starts an assistant the way the Mac app's 发送并创建 does. */
async function assistant(d: Daemon, permission: string, cwd: string, prompt: string, runtime = 'acp:stub') {
  const spec = await d.api('POST', '/api/harness/specs', {
    name: '写手', role: 'assistant', runtime_id: runtime, workspace_permission: permission,
  })
  assert.ok(spec.status < 300, JSON.stringify(spec.body))
  const { run } = (await d.api('POST', '/api/harness/runs', { owner: OWNER, title: 't', goal: prompt.slice(0, 200) })).body
  return d.api('POST', `/api/harness/runs/${run.runId}/agents`, {
    specId: spec.body.spec.specId, cwd, source: 'owner_ui', prompt, autoStart: true, requestId: randomUUID(),
  })
}

async function settled(d: Daemon, sessionId: string) {
  for (let i = 0; i < 200; i++) {
    const session = d.daemon.harness()!.store.getSession(sessionId)!
    if (session.state !== 'running' && !session.hasLiveExec) return session
    if (session.state === 'blocked') return session
    await delay(50)
  }
  throw new Error('the assistant did not settle')
}

it('a second message reaches an assistant whose agent no longer has the first conversation', async t => {
  const d = await bootAcpDaemon(t)
  const started = await assistant(d, 'read_only', repository(d), 'the code word is Osprey', 'acp:stub-forgets')
  assert.ok(started.status < 300, JSON.stringify(started.body))
  const { sessionId } = started.body.session ?? started.body.sessions[0]
  await settled(d, sessionId)

  const second = await d.api('POST', `/api/harness/sessions/${sessionId}/steer`, { message: 'which word?', action: 'steer' })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  await settled(d, sessionId)
  const last = d.log().filter(e => e.prompt).at(-1)!.prompt!
  assert.match(last, /which word\?/u)
  assert.match(last, /Osprey/u, 'the agent is told what was said before')
  const transcript = d.daemon.harness()!.store.loadTranscript(sessionId)
  assert.deepEqual(transcript.map(row => row.role), ['user', 'assistant', 'user', 'assistant'])
})

it('a writer works in its own worktree without asking, and asks before anything that leaves it', async t => {
  const d = await bootAcpDaemon(t)
  const repo = repository(d)
  const started = await assistant(d, 'accept_edits', repo, script(
    { op: 'native', kind: 'execute', input: { command: 'cat README.md; echo ---; tail -c 20 README.md | xxd' } },
    { op: 'native', kind: 'edit', paths: ['README.md'] },
    { op: 'native', kind: 'execute', input: { command: 'git push origin HEAD' } },
    { op: 'reply', text: 'done' },
  ))
  assert.ok(started.status < 300, JSON.stringify(started.body))
  const { sessionId, worktreePath } = started.body.session ?? started.body.sessions[0]
  assert.ok(existsSync(join(worktreePath, 'README.md')))
  const waiting = await settled(d, sessionId)
  assert.equal(waiting.state, 'blocked')
  assert.deepEqual(d.log().filter(e => e.asked).map(e => [e.asked, e.answer]), [['execute', 'yes'], ['edit', 'yes']])
  const { approvals } = (await d.api('GET', '/api/harness/approvals')).body
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].args.command, 'git push origin HEAD')
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'hello\n')
})

it('a writer in a folder without Git is refused in plain words', async t => {
  const d = await bootAcpDaemon(t)
  const plain = join(d.workspace, 'plain')
  mkdirSync(plain)
  const refused = await assistant(d, 'accept_edits', plain, 'edit something')
  assert.ok(refused.status >= 400)
  assert.match(refused.body.error, /只能在已有提交的 Git 文件夹里工作/u)
  assert.doesNotMatch(refused.body.error, /confinement|invariant|I7|worktree/iu)
})

it('only plain file commands on the worktree itself count as staying in it', (t: TestContext) => {
  const root = join(process.env.TMPDIR ?? '/tmp', `own-worktree-${randomUUID()}`)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'a.txt'), 'a')
  symlinkSync('/etc/hosts', join(root, 'link'))
  t.after(() => execFileSync('rm', ['-rf', root]))
  const stays = (command: unknown) => staysInOwnWorktree({ kind: 'execute', nativeSessionId: 'n', toolCallId: 'x', title: 'x', rawInput: { command }, locations: [] }, root)
  for (const command of [
    'ls -la', 'cat a.txt | head -5', "grep -rn 'a b' src && wc -l *.txt", 'git status --short', 'git diff HEAD -- a.txt 2>/dev/null',
    'cd src && ls', 'mkdir -p src/new && touch src/new/x', 'echo hi > a.txt', 'echo hi >> src/b.txt 2>&1', `cat ${root}/a.txt`,
    ['/bin/zsh', '-lc', 'cat a.txt'],
  ]) assert.equal(stays(command), true, String(command))
  for (const command of [
    'curl https://example.com', 'git push', 'git -C /tmp status', 'git commit -m x', 'cat ../secret', 'cat ~/.zshrc', 'cat /etc/passwd', 'cat link',
    'echo $(curl x)', 'echo `id`', 'cat $HOME/x', 'node x.js', 'FOO=1 ls', 'ls & curl x', 'echo x > /tmp/y', 'echo x > ../y',
    'rg --pre sh a', 'cat a.txt | sh', 'cd / && ls', 'cat <(id)', 'sort --compress-program=sh a.txt', '', undefined, 'ls; "cu"rl x', 'find . -exec sh {} +',
  ]) assert.equal(stays(command), false, String(command))
})
