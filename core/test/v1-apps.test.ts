import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { AppMarket } from '../extensions/app-market.ts'
import { catalogScenarioSchema } from '../extensions/scenario-manifest.ts'

// Version 1 apps are no longer offered, but the ones already installed still run. This file goes with their loader.
const owner = 'alice'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const app = {
  protocol: 'supamec.scenario.v1', trust: 'data', id: 'kiln', name: 'Kiln', author: 'Workspace', version: '1.0.0', description: 'Review a local sensor',
  sources: { reads: [], brings: [], observation: { protocol: 'observation.v1', pollIntervalMs: 10_000 } },
  sessions: [{ kind: 'app', unit: 'per-installation', surface: 'builtin:feed' }], tools: { mcp: [] }, actions: [], automations: [], skills: [],
  assistants: [{ id: 'temperature', name: 'Temperature', task: 'Check the temperature reading.' }],
}

function installation(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'v1-apps-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const boot = () => new AppMarket({ owner, stateDir, onInvalid: () => {} })
  const market = boot(), own = join(stateDir, 'apps', sha256(owner).slice(0, 32))
  return { boot, market, offered: join(market.catalogDir, 'kiln.json'), stored: join(own, 'installed', 'kiln.json'), journals: join(own, 'journals') }
}

it('an installed app stays the version the owner approved until they approve exactly the new one', async t => {
  const { boot, market, offered } = installation(t)
  writeFileSync(offered, JSON.stringify(app))
  const { digest } = market.list()[0]!
  assert.equal(market.mount(owner).length, 0, 'offered is not installed')
  market.change('kiln', 'install', digest)
  const [approved] = market.mount(owner)
  const readings = approved!.observations![0]!.open({})

  writeFileSync(offered, JSON.stringify({ ...app, version: '2.0.0', assistants: [] }))
  const [next] = market.list()
  assert.equal(next!.updateAvailable, true)
  assert.equal(boot().mount(owner)[0]?.version, '1.0.0')
  assert.throws(() => market.change('kiln', 'update', digest), /changed/u)
  market.change('kiln', 'update', next!.digest)
  assert.equal(market.mount(owner)[0]?.version, '2.0.0')
  await assert.rejects(readings.read({ from: '2025-01-01', to: '2025-02-01' }), /revoked/u, 'what the old version held no longer works')
  market.change('kiln', 'disable', next!.digest)
  assert.equal(market.mount(owner).length, 0)
})

it('an app installed in the oldest format keeps its data and its approval, and one altered on disk is not started', async t => {
  const { boot, offered, stored, journals } = installation(t)
  const { id, name, author, version, description, sources, assistants } = app
  const manifest = { protocol: 'supamec.app.v1', id, name, author, version, description, source: sources.observation, agents: assistants }
  const saved = { manifest, digest: sha256(JSON.stringify(manifest)), installation: randomUUID(), enabled: true, producerHash: sha256('producer') }
  const reading = { subject: 'oven', revision: '1', title: 'Reading', observedAt: '2026-12-01T00:00:00.000Z', fields: { temperature: 75 } }
  writeFileSync(join(journals, `${id}-${saved.installation}.jsonl`), JSON.stringify(reading) + '\n')
  for (const altered of [{ digest: '0'.repeat(64) }, { manifest: { ...manifest, agents: [] } }]) {
    writeFileSync(stored, JSON.stringify({ ...saved, ...altered }))
    assert.deepEqual(boot().mount(owner), [])
  }
  writeFileSync(stored, JSON.stringify(saved))
  writeFileSync(offered, JSON.stringify({ ...app, version: '2.0.0', assistants: [] }))
  const market = boot(), [pack] = market.mount(owner)
  const port = pack!.observations![0]!.open({})
  assert.deepEqual((await port.read({ from: '2026-11-30', to: '2026-12-02' })).items, [reading])
  assert.deepEqual(market.activeGrants(), [{ manifest: catalogScenarioSchema.parse(app), digest: saved.digest, installation: saved.installation, enabled: true }])
  assert.equal(JSON.parse(readFileSync(stored, 'utf8')).producerHash, saved.producerHash)
})
