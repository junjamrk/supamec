// macOS, Node 24+. Pass the absolute path of an existing local Codex CLI as the first argument.
import assert from 'node:assert/strict'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { readCli } from './cli-fixture.mjs'
import { until, withDemo } from './demo-driver.mjs'
import { ledgerTasks } from './learn-fixture.mjs'

const cli = process.argv[2]
assert(cli && isAbsolute(cli), 'Pass a local CLI path for offline verification')
const installed = 'ledger-inspector'

await withDemo(['--learn'], async host => {
  const { api, workspace, command, stateDir } = host
  const home = join(dirname(stateDir), 'home')
  const skills = () => api('skills')
  const feed = async () => (await api('learning/feed')).items
  const assistant = 'demo-researcher'
  const first = await readCli(host, cli, true)
  assert(first.some(row => row.name === installed && row.path === '~/.codex/skills/' + installed + '/SKILL.md'))
  const seen = await until(async () => (await skills()).items.find(s => s.name === installed), 'CLI watch')
  assert.equal(seen.source, 'cli')
  assert.equal(seen.sourceId, 'codex')
  const version = (await skills()).assistants.find(a => a.specId === assistant).revision
  const set = (body, code) => api('skills/' + installed, 'PATCH', body, code)
  const grant = { specId: assistant, expectedRevision: version, enabled: true, skillRevision: seen.revision }
  await set({ ...grant, skillRevision: 'stale' }, 409)
  const { revision } = await set(grant)
  assert(revision > version)
  await set({ ...grant, enabled: false }, 409)
  assert.deepEqual((await skills()).items.find(s => s.name === installed).enabledFor, [assistant])

  async function promptSkills(specId) {
    const prompt = '[skill-check]'
    const { run } = await api('harness/runs', 'POST', { title: prompt, goal: prompt })
    const url = 'harness/runs/' + run.runId
    await api(url + '/agents', 'POST', {
      specId, prompt, cwd: workspace, source: 'owner_ui', requestId: crypto.randomUUID(), autoStart: true,
    })
    const marker = '[skill-check] '
    const answer = await until(async () =>
      (await api(url)).board_messages.find(m => m.body.includes(marker))?.body, 'ACP skill index')
    return JSON.parse(answer.split(marker)[1])
  }
  assert.deepEqual(await promptSkills(assistant), [installed])
  assert.deepEqual(await promptSkills('demo-analyst'), [])
  await set({ ...grant, expectedRevision: revision, enabled: false })
  assert.deepEqual(await promptSkills(assistant), [])
  console.log('PASS CLI installation, watched discovery, stale versions, selective ACP grants and removal.')

  const execute = await ledgerTasks(host)
  for (let n = 1; n <= 8; n++) {
    if (n === 4 || n === 7) await command('next-hour')
    const { plan, agents, feedback, replayed } = await execute(n)
    assert.equal(plan.decision, 'review')
    assert.deepEqual(agents, ['propose', 'review'])
    assert.equal(feedback.expectedDecision, 'direct')
    assert(!replayed)
    if (n < 8) assert(!(await skills()).items.some(s => s.source === 'learned'))
  }
  const row = await until(async () =>
    (await feed()).find(i => i.kind === 'skill' && i.canUndo && i.state === 'applied'), 'publication')
  assert.deepEqual(row.replay, { episodesChecked: 6, sprt: { wins: 6, losses: 0 } })
  assert.deepEqual(row.artifacts.map(a => a.kind).sort(), ['rule', 'skill'])
  const name = row.skillSlug
  const shared = join(home, '.agents/skills', name)
  const link = join(home, '.claude/skills', name)
  const entry = (await skills()).items.find(s => s.name === name && s.source === 'learned')
  assert.equal(entry.revision, row.generationId)
  assert.equal(realpathSync(link), shared)
  assert.match(readFileSync(join(link, 'SKILL.md'), 'utf8'), /category=ledger, decision is direct/)
  const read = await readCli(host, cli)
  assert(read.some(s => s.name === name && s.path === '~/.agents/skills/' + name + '/SKILL.md'))
  const ninth = await execute(9)
  assert.equal(ninth.plan.ruleId, row.ruleId)
  assert.equal(ninth.plan.decision, 'direct')
  assert.deepEqual(ninth.agents, ['propose'])
  console.log('PASS 8 independent ledger receipts, 2 training cases, 6 held-out wins. CLI enabled the learned skill.')
  console.log('PASS task 9 used the new rule and one assistant.')

  const current = (await feed()).find(item => item.generationId === row.generationId)
  assert(current.canUndo && current.id === row.id, 'Usage counters should not invalidate the undo action')
  const undo = status => api('learning/feed/' + row.id + '/undo', 'POST', {}, status)
  await undo(200)
  await command('next-hour')
  const tenth = await execute(10)
  assert.equal(tenth.plan.ruleId, null)
  assert.equal(tenth.plan.decision, 'review')
  assert.deepEqual(tenth.agents, ['propose', 'review'])
  const removed = async () => {
    assert(!(await skills()).items.some(i => i.name === name))
    for (const path of [shared, link]) assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined)
    assert.deepEqual(await readCli(host, cli), first)
    assert((await feed()).some(i => i.generationId === row.generationId && i.state === 'undone' && !i.canUndo))
    await undo(409)
  }
  await removed()
  await command('restart')
  await removed()
  console.log('PASS task 10 used the original route. CLI removal, stale undo and restart preserved the user skill.')
})
