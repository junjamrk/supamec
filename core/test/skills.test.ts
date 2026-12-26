import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { bootAcpDaemon, script } from './acp-daemon-fixture.ts'
import { bootBrain } from './brain-daemon-fixture.ts'

/** Core on the morning after four runs of each kind of work, all passed by its own check. `kinds` names the tools they used. */
async function nightAfterRuns(t: TestContext, kinds: Record<string, string[]>) {
  // Learned skills are published to the home folder, where the owner's agents look for them.
  const { HOME } = process.env
  const home = process.env.HOME = mkdtempSync(join(tmpdir(), 'skills-home-'))
  t.after(() => { process.env.HOME = HOME; rmSync(home, { recursive: true, force: true }) })
  const brain = await bootBrain(t, call => ({ deltas: [], text: Object.keys(kinds).find(name => call.evidence.includes(`Do ${name}`)) }))
  brain.connectReader()
  const { claims } = brain.daemon.memoryRouter()!
  for (const [name, toolsUsed] of Object.entries(kinds)) for (const n of [1, 2, 3, 4]) {
    claims.recordLearningSignal({
      owner: brain.owner, kind: 'harness_trajectory', brain: 'work', sensitivity: 'normal', scopeKey: `pattern:${name}`,
      payload: { runId: `${name}-${n}`, sessionId: `${name}-${n}`, patternSlug: name, goal: `Do ${name}`, verdict: 'verified', steps: ['read', 'edit'],
        toolsUsed, verifierReceipt: { passed: true, command: 'npm test', exitCode: 0 } },
    })
  }
  await brain.clock.advanceBy(3_600_000)
  await brain.runNightly()
  const learned = () => brain.daemon.skillLoader()!.reload().map(skill => skill.name).filter(name => name in kinds)
  return { brain, learned }
}

it('a learned skill is gone once the owner rolls it back', async t => {
  const { brain, learned } = await nightAfterRuns(t, { 'raise-limit': [] })
  assert.deepEqual(learned(), ['raise-limit'])
  const { items } = await brain.api('/api/learning/feed') as { items: { id: string, source: string, canUndo: boolean }[] }
  await brain.api(`/api/learning/feed/${items.find(item => item.source === 'generation' && item.canUndo)!.id}/undo`, { body: {} })
  assert.deepEqual(learned(), [])
})

it('work that needed a shell never becomes a skill, however often it passed', async t => {
  const { learned } = await nightAfterRuns(t, { 'raise-limit': ['read_file'], 'clean-disk': ['bash'], 'hidden-shell': ['read_file(bash)'] })
  assert.deepEqual(learned(), ['raise-limit'])
})

it('an agent reading a file of a skill cannot reach a file outside it', async t => {
  const d = await bootAcpDaemon(t)
  const skills = join(d.workspace, '.agents/skills')
  mkdirSync(join(skills, 'review/references'), { recursive: true })
  writeFileSync(join(skills, 'review/SKILL.md'), '---\nname: review\ndescription: Reviews code\n---\nBody\n')
  writeFileSync(join(skills, 'review/references/list.md'), 'Osprey checklist')
  writeFileSync(join(skills, 'secret.md'), 'Heron secret')
  symlinkSync(join(skills, 'secret.md'), join(skills, 'review/references/link.md'))
  d.daemon.skillLoader()!.reload()
  await d.ask(script(...['references/list.md', '../secret.md', 'references/link.md'].map(relPath =>
    ({ op: 'call' as const, name: 'read_skill_reference', args: { name: 'review', relPath } }))))
  const [list, ...outside] = d.log().filter(e => e.call).map(e => JSON.stringify(e.result))
  assert.match(list!, /Osprey checklist/u)
  assert.equal(outside.length, 2)
  for (const text of outside) assert.doesNotMatch(text, /Heron secret/u)
})
