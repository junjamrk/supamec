import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { createSuperAgentDaemon } from '../main.ts'
import { readPackChoices } from '../storage/pack-choices.ts'
import { loopbackClient } from './loopback.ts'

function environment(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'source-choices-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const config = { stateDir, apiPort: 0, owner: 'alice', observeOnly: true }
  const options = {
    token: 'optional-pack-fixture-token',
    hasModelCredentials: () => false,
    binaryProber: () => null,
  }
  return { stateDir, config, options }
}

it('a message source the owner switched off stays off after a restart, whatever the config file says', async t => {
  const request = await loopbackClient(t)
  const { stateDir, config, options } = environment(t)
  const journalPath = join(stateDir, 'events.jsonl')
  writeFileSync(journalPath, '')
  const account = { tenant: 'T', accountId: 'A', journalPath, rooms: [{ id: 'R', kind: 'dm' }] }
  const connectors = { 'im-ingress': { slack: account, dingtalk: account } }
  const start = () => createSuperAgentDaemon({ ...options, config: { ...config, packs: { enabled: [] }, connectors } })
  const toggle = async (base: string, action: string) => {
    const response = await request(base + '/api/packs/im-ingress/' + action, {
      method: 'POST', headers: { 'X-Mec-Token': options.token },
    })
    assert.equal(response.status, 202)
    const result = await response.json() as { enabled: boolean, restartRequired: boolean }
    assert.equal(result.restartRequired, true)
    assert.equal(result.enabled, action === 'disable')
  }
  const first = start()
  try {
    const base = await first.start()
    assert.deepEqual(first.connectors, [])
    const response = await request(base + '/api/packs', { headers: { 'X-Mec-Token': options.token } })
    const { available } = await response.json() as { available: { id: string, enabled: boolean }[] }
    for (const id of ['feishu', 'im-ingress']) assert.equal(available.find(pack => pack.id === id)?.enabled, false)
    await toggle(base, 'enable')
  } finally { await first.stop() }
  const retired = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: [] }, connectors: { 'im-ingress': { slack: account } },
  } })
  assert.deepEqual(retired.packsEnabled, ['im-ingress'])
  assert.deepEqual(retired.connectors, [])
  const active = start()
  try {
    assert.deepEqual(active.packsEnabled, ['im-ingress'])
    assert.deepEqual(active.connectors, ['im-dingtalk'])
    const base = await active.start()
    assert.equal(active.packRegistry()?.get('im-ingress')?.id, 'im-ingress')
    await toggle(base, 'disable')
  } finally { await active.stop() }
  const disabled = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: ['im-ingress'], config: { 'im-ingress': { dingtalk: { invalid: true } } } },
    connectors: { 'im-ingress': { dingtalk: { ...account, journalPath: undefined, live: { credentialEnv: 'MEC_IM_DINGTALK_MISSING' } } } },
  } })
  assert.deepEqual(disabled.packsEnabled, [])
  assert.deepEqual(disabled.connectors, [])
  const other = createSuperAgentDaemon({ ...options, config: { ...config, owner: 'bob', connectors } })
  assert.deepEqual(other.connectors, ['im-dingtalk'])
  const configured = createSuperAgentDaemon({ ...options, config: { ...config, owner: 'bob',
    packs: { enabled: ['im-ingress'], config: connectors },
  } })
  assert.deepEqual(configured.connectors, ['im-dingtalk'])
})

it('no message source starts when the owner\'s choices cannot be read', t => {
  const { stateDir, config, options } = environment(t)
  const dbPath = join(stateDir, 'old.db')
  const db = new DatabaseSync(dbPath)
  db.close()
  assert.equal(readPackChoices(dbPath, 'owner').size, 0)
  const check = new DatabaseSync(dbPath, { readOnly: true })
  try { assert.deepEqual(check.prepare('SELECT name FROM sqlite_schema').all(), []) }
  finally { check.close() }
  writeFileSync(dbPath, 'invalid database')
  let built = false
  assert.throws(() => createSuperAgentDaemon({ ...options, config: { ...config, dbPath },
    packs: [{ id: 'custom', displayName: 'Custom', version: '1', createRuntimeConnectors() { built = true; return undefined } }],
  }), /database/)
  assert.equal(built, false)
})

it('a source switched off in one place of the config file is not started by another', async t => {
  const request = await loopbackClient(t)
  const { stateDir, config, options } = environment(t)
  const journalPath = join(stateDir, 'events.jsonl')
  writeFileSync(journalPath, '')
  const account = { tenant: 'T', accountId: 'A', journalPath, rooms: [{ id: 'R', kind: 'dm' }] }
  const daemon = createSuperAgentDaemon({ ...options, config: {
    ...config, packs: { enabled: ['im-ingress'], config: { 'im-ingress': { slack: account, dingtalk: account } } },
    connectors: { 'im-ingress': { enabled: false } },
  } })
  try {
    const base = await daemon.start()
    assert.deepEqual(daemon.connectors, [])
    const response = await request(base + '/api/status', { headers: { 'X-Mec-Token': options.token } })
    const status = await response.json() as { connectors: unknown[] }
    assert.deepEqual(status.connectors, [])
  } finally { await daemon.stop() }
})
