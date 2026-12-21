// Fields the clients draw that Core now derives, once, from data it already holds: every session's avatar,
// a group's member count, a worktree's title from its newest top-level run, and a run session's branch and line
// counts. Real Core (demo) for what the demo holds; Core's own DiffService on a temporary git repository for the
// working-tree fields, because the demo runs without git on PATH.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo } from './demo-driver.mjs'
import { sessionAvatar } from '../../core/sessions/avatar.ts'

const groupPictures = ['group-launch', 'group-q4', 'group-hiring', 'group-news', 'group-pair', 'group-seed']

await withDemo(['--verify-sources'], async ({ api, command, rows, workspace }) => {
  const sessions = async () => (await api('sessions')).sessions
  const before = await sessions()
  for (const s of before) assert(s.avatar && (s.avatar.kind === 'image' || /^#[0-9a-f]{6}$/.test(s.avatar.color)), s.title)
  const people = Object.fromEntries(before.filter(s => s.kind === 'person').map(s => [s.title, s.avatar]))
  // With --verify-sources the seeded Slack contact 陈默 gives way to the Slack fixture; the rule for him is below.
  assert.deepEqual(Object.fromEntries(Object.entries(people).map(([title, avatar]) => [title, avatar.text])),
    { 小林: '林', 小周: '周', 赵宁: '赵' })
  assert.equal(new Set(Object.values(people).map(avatar => avatar.color)).size, 3)
  const group = before.find(s => s.kind === 'group')
  assert(groupPictures.includes(group.avatar.asset))
  const specs = new Map((await api('harness/specs')).specs.map(spec => [spec.specId, spec.avatar]))
  for (const s of before.filter(s => s.kind === 'assistant')) assert.deepEqual(s.avatar, { kind: 'image', asset: specs.get(s.specId) })
  console.log('PASS every session has an avatar: 小林 林, 小周 周, 赵宁 赵 in three colours; the group a built-in picture; assistants their own')

  const [{ data }] = rows('SELECT data FROM conversations WHERE ref=?', group.streams[0])
  assert.equal(group.memberCount, JSON.parse(data).members.length)
  console.log('PASS the group carries its source-reported member count:', group.memberCount)

  const { run } = await api('harness/runs', 'POST', { title: 'MR!17 超时重试预审与单测' })
  await api('harness/runs/' + run.runId + '/agents', 'POST', { specId: 'demo-engineer', cwd: workspace, autoStart: false })
  const tree = (await sessions()).find(s => s.kind === 'worktree' && s.runIds.includes(run.runId))
  assert.equal(tree.title, 'MR!17 超时重试预审与单测')
  assert.equal(tree.avatar.kind, 'monogram')
  console.log('PASS the worktree is titled by its newest top-level run, not its folder')

  await command('restart')
  const after = new Map((await sessions()).map(s => [s.id, s.avatar]))
  for (const s of before) assert.deepEqual(after.get(s.id), s.avatar, s.title)
  console.log('PASS every avatar is the same after a restart')
})

// The distinguishing character: a surname, or the given name after a familiar prefix.
for (const [title, text] of [['陈默', '陈'], ['小林', '林'], ['老周', '周'], ['Su Qing', 'SQ'], ['#launch-review', 'LR']]) {
  assert.equal(sessionAvatar({ id: title, kind: 'person', title, key: ['o', 's', 'm', title] }).text, text, title)
}
// Two accounts that share a name stay apart; a rename keeps the colour.
const su = (account, title) => sessionAvatar({ id: 'x', kind: 'person', title, key: ['owner', 'slack', 'ref:slack/T/participant/me', account] })
const [first, second] = [su('ref:slack/T/participant/USUQING', '苏晴'), su('ref:slack/T/participant/USUQING2', '苏晴')]
assert.equal(first.text, second.text)
assert.notEqual(first.color, second.color)
assert.equal(su('ref:slack/T/participant/USUQING', '晴晴').color, first.color)
console.log('PASS two accounts named 苏晴 get different colours; renaming one keeps its colour')

// Branch and line counts come from DiffService, refreshed off the request path when the session row changes.
const { Store } = await import('../../core/storage/store.ts')
const { DiffService } = await import('../../core/harness/diff-service.ts')
const repo = realpathSync(mkdtempSync(join(tmpdir(), 'fields-repo-')))
const store = new Store(':memory:')
try {
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args])
  git('init', '-q', '-b', 'feature/retry')
  writeFileSync(join(repo, 'retry.ts'), 'export const attempts = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'start')
  writeFileSync(join(repo, 'retry.ts'), 'export const attempts = 3\nexport const backoffMs = 200\n')
  const now = Date.now()
  const created = store.harness.createRun({ owner: 'fields', title: 'Retry', nowMs: now })
  const spec = store.harness.upsertAgentSpec({ owner: 'fields', specId: 'helper', name: 'Helper', role: 'worker',
    runtimeId: 'internal', model: 'fixture', defaultCwd: repo, sandboxTier: 'seatbelt_ro', nowMs: now })
  const session = store.harness.createSession({ runId: created.runId, agentSpecId: spec.specId, runtimeId: spec.runtimeId,
    model: spec.model, role: 'worker', sandboxTier: spec.sandboxTier, cwd: repo, bootEpoch: 'fixture', state: 'waiting', nowMs: now })
  const diff = new DiffService({ store: store.harness })
  assert.equal(diff.summary(session), undefined)
  await sleep(50)
  assert.deepEqual(diff.summary(session), { branch: 'feature/retry', diffStat: { additions: 2, deletions: 1 } })
  const path = process.env.PATH
  process.env.PATH = ''
  try {
    assert.deepEqual(diff.summary(session), { branch: 'feature/retry', diffStat: { additions: 2, deletions: 1 } })
  } finally { process.env.PATH = path }
  console.log('PASS branch and line counts as the diff tab counts them; a repeated read runs no git')
} finally {
  store.close()
  rmSync(repo, { recursive: true, force: true })
}
