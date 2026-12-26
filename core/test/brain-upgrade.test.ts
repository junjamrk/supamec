import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER } from './acp-daemon-fixture.ts'

it('memories kept by an older version are still there after an upgrade, once each, and private ones only in the private brain', async (t) => {
  const state = join(realpathSync(mkdtempSync(join(tmpdir(), 'brain-upgrade-'))), '.mec')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  // Before the brain existed, memories were rows of their own.
  const old = new Store(join(state, 'super-agent.sqlite'))
  const row = { owner: OWNER, sourceRef: 'owner:local', origin: 'owner_local', at: Date.parse('2026-12-01T12:00:00.000Z') } as const
  old.ownerMemory.writeMemory({ ...row, section: 'fact', project: 'alpha', key: 'deploy_day', value: 'Wednesday' })
  old.ownerMemory.writeMemory({ ...row, section: 'memory', project: 'private-brain/finance', key: 'salary_band', value: 'Band seven' })
  old.close()

  const core = await bootAcpDaemon(t, {}, state)
  const items = (await core.api('GET', '/api/memory')).body.items as { key: string, value: string, brain?: string }[]
  assert.deepEqual(items.map(item => [item.key, item.value, item.brain]).sort(), [['deploy_day', 'Wednesday', 'work'], ['salary_band', 'Band seven', 'private']])
})
