import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildCanonicalScenarioSigningPayload, computeScenarioDirectoryDigest } from '../../packs/scenario-loader-security.ts'
import { ScenarioLoader } from '../../packs/scenario-loader.ts'
import { ScenarioPackRegistry } from '../../packs/types.ts'
import { VirtualClock } from '../clock.ts'
import { HookBus } from '../hooks/bus.ts'
import { createEngine } from '../main.ts'
import { buildMcpStdioSpawnSpec, McpClientHub, parseMcpHubConfig } from '../mcp/client-hub.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { loopbackClient } from './loopback.ts'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const trustedPublicKeys = { developer: publicKey.export({ type: 'spki', format: 'pem' }).toString() }

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-packs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Writes the checksum of the folder into its manifest, and a signature when `key` is given. */
function seal(pack: string, key?: typeof privateKey) {
  const path = join(pack, 'scenario.json'), manifest = JSON.parse(readFileSync(path, 'utf8'))
  const digest = computeScenarioDirectoryDigest(pack)
  manifest.integrity = 'sha256-' + digest
  if (key) manifest.signature = 'ed25519:' + sign(null, buildCanonicalScenarioSigningPayload(manifest, digest), key).toString('base64')
  writeFileSync(path, JSON.stringify(manifest))
}

function pack(plugins: string, id: string, manifest: object, files: Record<string, string> = {}) {
  const dir = join(plugins, id)
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify({
    protocol: 'supamec.scenario.v1', id, name: id, version: '1.0.0', author: 'Test', description: 'Test pack', trust: 'declarative',
    sources: { reads: [], brings: [] }, sessions: [], assistants: [], tools: { mcp: [] }, actions: [], automations: [], skills: [], ...manifest,
  }))
  return dir
}

it('a plug-in runs inside Core only with a signature the owner trusts, over exactly the files that were signed', async t => {
  const plugins = folder(t), hookBus = new HookBus()
  const worker = { trust: 'trusted-worker', publicKeyId: 'developer', worker: { kind: 'tool', permissions: ['tools', 'hooks:write'], entrypoint: 'index.mjs' } }
  const code = 'export function register(api) { api.registerHook({ id: "guard", event: "beforeToolCall", kind: "in_process", handler() { return { block: true, reason: "guard" } } }) }\n'
  const signed = pack(plugins, 'signed', worker, { 'index.mjs': code, 'rules.json': '{}' })
  seal(signed, privateKey)
  seal(pack(plugins, 'unsigned', { ...worker, publicKeyId: undefined }, { 'index.mjs': code }))
  seal(pack(plugins, 'other-key', worker, { 'index.mjs': code }), generateKeyPairSync('ed25519').privateKey)
  const grant = { permissions: ['tools', 'hooks:write'] as const }
  const loader = new ScenarioLoader({ pluginsDir: plugins, hookBus, trustedPublicKeys, pluginGrants: { signed: grant, unsigned: grant, 'other-key': grant } })
  t.after(() => loader.closeAll())
  const { loaded, failed } = await loader.loadAll()
  assert.deepEqual(loaded, ['signed'])
  assert.deepEqual(failed.map(each => each.id).sort(), ['other-key', 'unsigned'])
  assert.equal((await hookBus.emitBeforeToolCall({ toolName: 'any', args: {} })).blocked, true)

  writeFileSync(join(signed, 'rules.json'), '{"changed":true}')
  const refusal = async () => (await loader.loadAll()).failed.find(each => each.id === 'signed')?.error ?? ''
  assert.match(await refusal(), /integrity/iu)
  seal(signed)
  assert.match(await refusal(), /signature/iu, 'a new checksum does not make the change signed')
})

it('an unsigned plug-in runs in the sandbox, reaches only the hosts it was granted, and asks before each use otherwise', async t => {
  const dir = folder(t), plugins = join(dir, 'plugins')
  const tools = { mcp: [{ command: process.execPath, args: [], permissions: ['tools', 'fs', 'network'] }] }
  for (const id of ['granted', 'plain']) seal(pack(plugins, id, { tools }))
  const broker = new EgressBroker({
    socketPath: join(dir, 'broker.sock'), allowedDomains: ['granted.example.test', 'other.example.test'],
    sessionTokenSecret: 'plugin-secret', dnsResolver: async () => ['93.184.216.34'],
    upstreamHandler: async () => ({ statusCode: 200, body: '' }),
  })
  await broker.listen()
  t.after(() => broker.close())
  const reached: Record<string, boolean[]> = {}
  const hub = new McpClientHub({
    config: parseMcpHubConfig({ mcpServers: {} }),
    // Everything up to starting the program is the product's. The program itself is a stand-in.
    transportFactory: async server => {
      assert.ok(server.transport === 'stdio')
      const spec = buildMcpStdioSpawnSpec(server, { egressBroker: broker, baseEnv: {}, platform: 'darwin', binaryResolver: () => '/usr/bin/sandbox-exec' })
      t.after(() => { for (const path of spec.cleanupDirs) rmSync(path, { recursive: true, force: true }) })
      assert.equal(spec.command, '/usr/bin/sandbox-exec')
      const allowed = (host: string) => new Promise<boolean>((resolve, reject) => {
        const token = spec.egressSessionToken && { 'x-mec-session-token': spec.egressSessionToken }
        request({ socketPath: broker.socketPath, path: `http://${host}/`, headers: { host, ...token } },
          answer => { answer.resume(); resolve(answer.statusCode === 200) }).on('error', reject).end()
      })
      reached[server.id] = [await allowed('granted.example.test'), await allowed('other.example.test')]
      const [client, far] = InMemoryTransport.createLinkedPair()
      const program = new McpServer({ name: server.id, version: '1.0.0' }, { capabilities: { tools: {} } })
      program.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] }))
      await program.connect(far)
      t.after(() => program.close())
      return { transport: client }
    },
  })
  const toolPlane = new UnifiedToolPlane(), registry = new ScenarioPackRegistry()
  t.after(async () => { await registry.closeDynamicPacks(); await hub.close() })
  await registry.loadDynamicPacks(plugins, { mcpClientHub: hub, toolPlane, pluginGrants: {
    granted: { permissions: ['tools', 'fs', 'network'], allowedDomains: ['granted.example.test'], allowedMcpCommands: [process.execPath] },
    plain: { allowedMcpCommands: [process.execPath] },
  } })
  assert.deepEqual(reached, { plugin_granted: [true, false], plugin_plain: [false, false] })
  const policy = (id: string) => toolPlane.getDescriptor(`mcp.plugin_${id}.ping`)?.defaultPolicy
  assert.deepEqual([policy('granted'), policy('plain')], ['always_allow', 'require_approval'])
  await registry.disableDynamicPack('granted')
  assert.deepEqual([policy('granted'), policy('plain')], [undefined, 'require_approval'])
})

it('a signed source plug-in brings a ticket once, also across a restart, and nothing after the owner disables it', async t => {
  const dir = folder(t), plugins = join(dir, 'plugins'), id = 'ticket-journal'
  await loopbackClient(t)
  seal(pack(plugins, id, {
    trust: 'trusted-worker', publicKeyId: 'developer', sources: { reads: [], brings: [id] },
    worker: { kind: 'connector', permissions: ['fs'], entrypoint: 'index.mjs', engineVersion: '^4.0.0', hooks: [] },
  }, { 'index.mjs': readFileSync(new URL('../../packs/templates/artifact-source/index.mjs', import.meta.url), 'utf8') }), privateKey)
  const dbPath = join(dir, 'state.sqlite'), journalPath = join(dir, 'tickets.jsonl')
  writeFileSync(journalPath, '')
  const clock = new VirtualClock('2030-01-01T00:01:00Z')
  const engine = createEngine({
    dbPath, clock, packs: [], packIds: [id], packConfigs: { [id]: { journalPath } }, trustedPublicKeys,
    pluginGrants: { [id]: { permissions: ['fs'] } }, connectors: {}, capabilities: [], pluginsDir: plugins, apiPort: 0,
  })
  await engine.start()
  t.after(() => engine.stop())
  engine.routineScheduler()!.createRoutine({ owner: 'owner', routineId: 'review', kind: 'event', title: 'Review the ticket', state: 'active',
    match: { eventKind: 'artifact', source: id, action: 'harness' } })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => db.close())
  const seen = () => ({
    tickets: db.prepare("SELECT artifact_key AS key FROM artifacts_index WHERE owner='owner' ORDER BY 1").all().map(row => row.key),
    runs: db.prepare("SELECT count(*) AS n FROM runs WHERE title='Routine: Review the ticket'").get()!.n,
  })
  const poll = async (ticket?: object) => {
    if (ticket) writeFileSync(journalPath, JSON.stringify({ state: 'open', title: 'Queue delay', ...ticket }) + '\n')
    await clock.advanceBy(16_000)
    await engine.sensorBus()!.drain()
  }
  await poll({ revision: 'r1', key: 'T17', at: '2030-01-01T00:01:04Z' })
  assert.deepEqual(seen(), { tickets: ['ticket:T17'], runs: 1 })
  await engine.stop()
  await engine.start()
  await poll()
  assert.deepEqual(seen(), { tickets: ['ticket:T17'], runs: 1 })
  await engine.packRegistry()!.disableDynamicPack(id)
  await poll({ revision: 'r2', key: 'T18', at: '2030-01-01T00:01:40Z' })
  assert.deepEqual(seen(), { tickets: ['ticket:T17'], runs: 1 })
})
