import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { SHARED_AUDIENCE } from '../learning/artifacts.ts'
import { learningCodingHooks } from '../learning/coding-hooks.ts'
import { LearningService } from '../learning/service.ts'
import { Store } from '../storage/store.ts'
import { runIsolatedGit } from '../workspace/worktree-manager.ts'
import { repository } from './scripted-agent.ts'

it('lends an agent the learned context and leaves only its own change behind', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-pack-'))
  const store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const repo = repository(dir, { 'AGENTS.md': '# House rules\n' })
  const learning = new LearningService({ db: store.rawDb })
  const common = { owner: 'owner', topic: 'code_change', audience: SHARED_AUDIENCE, sourceTasks: ['task'], status: 'active' as const }
  learning.ledger.upsertArtifact({ ...common, kind: 'skill', body: { kind: 'skill', slug: 'ship-it', markdown: '---\nname: ship-it\ndescription: Ship\n---\n' } })
  learning.ledger.upsertArtifact({ ...common, kind: 'playbook_bullet', body: { kind: 'playbook_bullet', text: 'Keep functions short', helpful: 1, harmful: 0 } })

  const hooks = learningCodingHooks(learning)
  await hooks.prepareWorkspace!(repo, { runId: 'r', sessionId: 's', owner: 'owner', role: 'worker', prompt: 'ship' })
  const skill = join(repo, '.claude', 'skills', 'ship-it', 'SKILL.md')
  assert.equal(existsSync(skill), true)
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /Keep functions short/u)

  writeFileSync(join(repo, 'work.txt'), 'done\n')
  hooks.cleanWorkspace!(repo, 'owner')
  assert.equal(runIsolatedGit(repo, ['status', '--porcelain', '-uall']).trim(), '?? work.txt')
})
