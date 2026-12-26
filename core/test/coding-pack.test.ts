import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { createCodingTools } from '../../packs/coding/code-tools.ts'
import { createGitForgeChannelWriters } from '../../packs/coding/git-forge-transports.ts'
import { commitWorktree, prepareWorktree } from '../../packs/coding/index.ts'
import type { ActionIntent } from '../domain.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })

function repository(dir: string) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'app.ts'), 'export const a = 1\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'one')
  return dir
}

function folder(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coding-pack-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** The coding tools of an agent that was given these folders. */
function toolsFor(...roots: string[]) {
  const tools = createCodingTools({ defaultWorkspaceRoot: roots[0], allowedWorkspaceRoots: roots })
  return async (name: string, args: object) => await tools.find(tool => tool.name === name)!.execute(args, {} as never) as Record<string, unknown>
}

const newFile = (path: string) => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,1 @@\n+#!/bin/sh\n`

it('the coding tools stay in the folders they were given, and out of the private brain in any case', async t => {
  const root = folder(t)
  const [repo, other, brain] = ['repo', 'other', 'brains/private-brain'].map(name => repository(join(root, name))) as [string, string, string]
  symlinkSync(join(other, 'app.ts'), join(repo, 'link.ts'))
  const use = toolsFor(repo, brain)
  assert.match(JSON.stringify(await use('file_read', { path: 'app.ts' })), /export const a = 1/u)
  for (const args of [{ workspaceRoot: other, path: 'app.ts' }, { workspaceRoot: repo + '/../other', path: 'app.ts' }, { path: '../other/app.ts' },
    { path: 'link.ts' }, { workspaceRoot: brain, path: 'app.ts' }]) await assert.rejects(use('file_read', args), JSON.stringify(args))
  await assert.rejects(use('apply_patch', { patch: newFile('../other/new.ts') }))
  assert.equal(existsSync(join(other, 'new.ts')), false)
  await use('apply_patch', { patch: newFile('new.ts') })
  assert.equal(existsSync(join(repo, 'new.ts')), true)
})

it('the coding tools cannot plant a git hook or change the git settings, however the folder is spelled', async t => {
  const repo = repository(join(folder(t), 'repo'))
  const config = readFileSync(join(repo, '.git/config'), 'utf8')
  const use = toolsFor(repo)
  for (const name of ['.git', '.GIT', '.Git']) {
    await assert.rejects(use('file_edit', { path: name + '/config', oldText: '[core]', newText: '[core]\n\tfsmonitor = ./run-me' }), name)
    await assert.rejects(use('apply_patch', { patch: newFile(name + '/hooks/post-checkout') }), name)
  }
  assert.equal(readFileSync(join(repo, '.git/config'), 'utf8'), config)
  assert.equal(existsSync(join(repo, '.git/hooks/post-checkout')), false)
})

it('a branch name that is really a git option does not make git write a file', async t => {
  const root = folder(t)
  const repo = repository(join(root, 'repo'))
  writeFileSync(join(repo, 'app.ts'), 'export const a = 2\n')
  const use = toolsFor(repo)
  assert.match(JSON.stringify(await use('git_diff', { baseRef: 'HEAD' })), /a = 2/u)
  for (const [name, args] of [['git_diff', { baseRef: `--output=${root}/written` }], ['git_log', { ref: `--output=${root}/written` }]] as const) {
    await use(name, args).catch(() => {})
    assert.equal(existsSync(join(root, 'written')), false, name)
  }
})

it('a pull request is not opened when the branch has moved since the owner approved it', async t => {
  const root = folder(t)
  const { worktreePath, branchName } = prepareWorktree({ repoDir: repository(join(root, 'repo')), worktreesRoot: join(root, 'trees'), runId: 'r', sessionId: 's' })
  const change = (text: string) => { writeFileSync(join(worktreePath, 'app.ts'), text); return commitWorktree({ worktreePath, message: text }).commitSha }
  const headSha = change('export const a = 2\n')
  let opened = 0
  const writer = createGitForgeChannelWriters({ githubTransport: {
    async getPullRequest(repo, number) { return { id: '1', number, repo, title: 'T', state: 'open', headBranch: branchName, baseBranch: 'main' } },
    async getPullRequestDiff() { return '' },
    async getCiLogs(_repo, runId) { return { runId, status: 'ok', logs: '' } },
    async executeWrite() { opened += 1; return { receipt: 'https://github.com/org/repo/pull/1' } },
  } }).find(entry => entry.channelId === 'github_pr')!
  const approved: ActionIntent = { channel: 'github_pr', kind: 'open_pr', target: 'org/repo', redLines: ['git_push_or_mr'],
    payload: { worktreePath, headSha, expectedHeadSha: headSha, expectedBranch: branchName } }
  assert.equal((await writer.write(approved, 'grant')).state, 'confirmed')
  change('export const a = 3\n')
  assert.equal((await writer.write(approved, 'grant')).state, 'denied')
  assert.equal(opened, 1)
})

it('a writer gets no empty folder in place of a worktree that could not be made', t => {
  const root = folder(t)
  mkdirSync(join(root, 'not-a-repo'))
  mkdirSync(join(root, 'no-commits'))
  git(join(root, 'no-commits'), 'init', '-q')
  for (const name of ['not-a-repo', 'no-commits']) {
    const worktreePath = join(root, 'trees', name)
    assert.throws(() => prepareWorktree({ repoDir: join(root, name), runId: 'r', sessionId: 's', worktreePath }))
    assert.equal(existsSync(worktreePath), false, name)
  }
})
