import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HookBus } from '../../core/hooks/bus.ts'
import { buildMcpStdioSpawnSpec, McpClientHub } from '../../core/mcp/client-hub.ts'
import { ScenarioPackRegistry } from '../../core/sdk/pack.ts'
import { UnifiedToolPlane } from '../../core/tools/registry.ts'
import { ScenarioLoader } from '../../packs/scenario-loader.ts'
import { buildCanonicalScenarioSigningPayload, computeScenarioDirectoryDigest } from '../../packs/scenario-loader-security.ts'

const root = mkdtempSync(join(tmpdir(), 'verify-loader-'))
const pluginsDir = join(root, 'scenarios')
const log = join(root, 'executions')
const executions = () => existsSync(log) ? readFileSync(log, 'utf8') : ''
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const trustedPublicKeys = { fixture: publicKey.export({ type: 'spki', format: 'pem' }) }
const fields = {
  protocol: 'supamec.scenario.v1', version: '1.0.0', author: 'Local', description: 'Loader check',
  sources: { reads: [], brings: [] }, sessions: [], assistants: [], tools: { mcp: [] },
  actions: [], automations: [], skills: [],
}

function write(dir, manifest) {
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(manifest))
}

function seal(dir, manifest, shouldSign = false) {
  write(dir, manifest)
  const digest = computeScenarioDirectoryDigest(dir)
  const sealed = { ...manifest, integrity: 'sha256-' + digest }
  if (shouldSign) {
    const payload = buildCanonicalScenarioSigningPayload(manifest, digest)
    sealed.signature = 'ed25519:' + sign(null, payload, privateKey).toString('base64')
  }
  write(dir, sealed)
  return sealed
}

async function workers() {
  const id = 'guard'
  const dir = join(pluginsDir, id)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  const entry = join(dir, 'guard.mjs')
  const rules = join(dir, 'lib', 'rules.mjs')
  const code = `
    import { appendFileSync } from 'node:fs'
    import { reason } from './lib/rules.mjs'
    const record = event => appendFileSync(${JSON.stringify(log)}, event)
    record('import;')
    export function register(api) {
      record('register;')
      api.registerPack({ id: 'guard', displayName: 'Guard', version: '1.0.0', manifest: { id: 'fake' } })
      api.registerHook({ id: 'memory', event: 'beforeMemoryWrite', kind: 'in_process',
        handler() { return { block: true, reason } } })
    }`
  writeFileSync(entry, code)
  writeFileSync(rules, "export const reason = 'first'")
  const worker = { kind: 'memory', entrypoint: 'guard.mjs', permissions: ['memory', 'hooks:write'], engineVersion: '^4.0.0' }
  const manifest = { ...fields, id, name: 'Guard', trust: 'trusted-worker', publicKeyId: 'fixture', worker }
  const hookBus = new HookBus()
  const packRegistry = new ScenarioPackRegistry()
  const mcpClientHub = new McpClientHub({ config: { servers: {} }, transportFactory() { throw new Error('Unexpected MCP') } })
  const options = { pluginsDir, packRegistry, hookBus, trustedPublicKeys, mcpClientHub }
  const grant = { permissions: worker.permissions }
  const loader = new ScenarioLoader({ ...options, pluginGrants: { guard: grant } })
  const memory = () => hookBus.emitBeforeMemoryWrite({ owner: 'local', brain: 'work', content: 'test' })
  try {
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, kind: 'memory', entrypoint: 'guard.mjs' }))
    assert.deepEqual(await loader.loadAll(), { loaded: [], failed: [] })
    await assert.rejects(loader.loadPack(dir), /scenario\.json/)
    rmSync(join(dir, 'plugin.json'))
    for (const invalid of [
      { ...manifest, entrypoint: 'guard.mjs' }, { ...manifest, trust: 'trusted' },
      { ...manifest, worker: { ...worker, entrypoint: '../guard.mjs' } },
      { ...manifest, worker: { ...worker, engines: { mec: '*' } } },
    ]) {
      write(dir, invalid)
      await assert.rejects(loader.loadPack(dir), { name: 'ZodError' })
    }

    seal(dir, manifest)
    await assert.rejects(loader.loadPack(dir), /host trusted id/)
    const signed = seal(dir, manifest, true)
    for (const trust of [{}, { trustedPluginIds: [id] }]) {
      for (const pluginGrants of [{}, { guard: { allowedMcpCommands: [process.execPath] } }, { guard: { permissions: ['memory'] } }]) {
        const denied = new ScenarioLoader({ ...options, ...trust, pluginGrants })
        try { await assert.rejects(denied.loadPack(dir), /host grant/) } finally { await denied.closeAll() }
      }
    }
    seal(dir, { ...manifest, worker: { ...worker, engineVersion: '^9.0.0' } }, true)
    await assert.rejects(loader.loadPack(dir), /incompatible/)
    seal(dir, { ...manifest, worker: { ...worker, hooks: ['beforeToolCall'] } }, true)
    await assert.rejects(loader.loadPack(dir), /permission 'tools'/)
    seal(dir, { ...manifest, publicKeyId: 'other' }, true)
    await assert.rejects(loader.loadPack(dir), /signature verification failed/)
    assert.equal(executions(), '')
    assert.deepEqual(packRegistry.list(), [])

    write(dir, { ...Object.fromEntries(Object.entries(signed).reverse()), worker: Object.fromEntries(Object.entries(worker).reverse()) })
    assert.deepEqual(await loader.loadAll(), { loaded: [id], failed: [] })
    assert.equal(executions(), 'import;register;')
    assert.deepEqual(packRegistry.get(id).manifest, signed)
    assert.equal((await memory()).reason, 'first')

    for (const change of [{ enabled: false }, { name: 'Replaced' }, { worker: { ...worker, permissions: [] } }]) {
      write(dir, { ...signed, ...change })
      await assert.rejects(loader.loadPack(dir), /integrity mismatch/)
      seal(dir, { ...signed, ...change })
      await assert.rejects(loader.loadPack(dir), /signature verification failed/)
    }
    write(dir, signed)
    writeFileSync(entry, code + '\n// changed')
    await assert.rejects(loader.loadPack(dir), /integrity mismatch/)
    seal(dir, signed)
    await assert.rejects(loader.loadPack(dir), /signature verification failed/)
    writeFileSync(entry, code)
    writeFileSync(rules, "export const reason = 'second'")
    seal(dir, signed)
    await assert.rejects(loader.loadPack(dir), /signature verification failed/)
    assert.equal((await memory()).reason, 'first')
    assert.equal(executions(), 'import;register;')
    seal(dir, manifest, true)
    await loader.loadPack(dir)
    assert.equal((await memory()).reason, 'second')
    await loader.disablePack(id)
    assert.equal((await memory()).blocked, false)
    assert.equal(packRegistry.get(id), undefined)
    await loader.enablePack(id)
    assert.equal((await memory()).reason, 'second')
    symlinkSync(rules, join(dir, 'link'))
    await assert.rejects(loader.loadPack(dir), /regular files/)
    rmSync(join(dir, 'link'))
  } finally {
    await loader.closeAll()
  }
  assert.deepEqual(hookBus.list(), [])
  assert.deepEqual(packRegistry.list(), [])

  const host = new ScenarioLoader({ ...options, trustedPluginIds: [id], pluginGrants: { guard: grant } })
  try {
    seal(dir, manifest)
    assert.equal((await host.loadPack(dir)).loaded, true)
    assert.equal(packRegistry.get(id).manifest.id, id)
    await host.unloadPack(id)
    seal(dir, { ...manifest, worker: { ...worker, hooks: [] } })
    await assert.rejects(host.loadPack(dir), /undeclared hook/)
    assert.deepEqual(hookBus.list(), [])
    writeFileSync(entry, code.replace('api.registerHook({', 'for (let i = 0; i < 2; i++) api.registerHook({'))
    seal(dir, manifest)
    await assert.rejects(host.loadPack(dir), /Duplicate hook/)
    assert.deepEqual(hookBus.list(), [])
    assert.deepEqual(packRegistry.list(), [])
    writeFileSync(entry, "export const pack = { id:'guard', version:'1.0.0', displayName:'Guard', tools:[{}] }")
    seal(dir, manifest)
    await assert.rejects(host.loadPack(dir), /permission 'tools'/)
    assert.deepEqual(packRegistry.list(), [])
    const other = join(pluginsDir, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'guard.mjs'), code)
    seal(other, manifest)
    await assert.rejects(host.loadPack(other), /matching installed directory/)
    rmSync(other, { recursive: true })
  } finally {
    await host.closeAll()
    await mcpClientHub.close()
  }
}

async function declarative() {
  const id = 'local-mcp'
  const dir = join(pluginsDir, id)
  mkdirSync(dir)
  const entry = join(dir, 'bundled.mjs')
  writeFileSync(entry, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(log)}, 'bundled')`)
  const before = executions()
  const server = { command: process.execPath, args: [], permissions: ['tools', 'network', 'fs'] }
  const manifest = { ...fields, id, name: 'Local', trust: 'declarative', tools: { mcp: [server] } }
  const observed = []
  const hub = new McpClientHub({
    config: { servers: {} },
    transportFactory(config) {
      observed.push(config)
      return { transport: {
        async start() {},
        async close() { this.onclose?.() },
        async send(request) {
          if (!('id' in request)) return
          const result = request.method === 'initialize'
            ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: id, version: '1.0.0' } }
            : { tools: [{ name: 'ping', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
          queueMicrotask(() => this.onmessage({ jsonrpc: '2.0', id: request.id, result }))
        },
      } }
    },
  })
  const toolPlane = new UnifiedToolPlane()
  const grant = { allowedMcpCommands: [process.execPath, entry] }
  const options = { pluginsDir, trustedPublicKeys, trustedPluginIds: [id], toolPlane, mcpClientHub: hub }
  const loader = new ScenarioLoader({ ...options, pluginGrants: { [id]: grant } })
  const tool = 'mcp.plugin_local-mcp.ping'
  try {
    for (const [mcp, error] of [
      [[], /exactly one/], [[server, server], /exactly one/],
      [[{ ...server, command: './bundled.mjs' }], /host-approved/],
      [[{ ...server, command: entry }], /outside/],
      [[{ ...server, args: [entry] }], /arguments/],
      [[{ ...server, permissions: ['unknown'] }], /unknown permission/],
    ]) {
      seal(dir, { ...manifest, tools: { mcp } })
      await assert.rejects(loader.loadPack(dir), error)
    }
    write(dir, manifest)
    await assert.rejects(loader.loadPack(dir), /missing required SHA-256/)
    const pinned = new ScenarioLoader({ ...options, pluginGrants: { [id]: { ...grant, allowedMcpArgs: [entry] } } })
    try {
      seal(dir, { ...manifest, tools: { mcp: [{ ...server, args: [entry] }] } })
      await assert.rejects(pinned.loadPack(dir), /bundled files/)
    } finally {
      await pinned.closeAll()
    }
    assert.equal(observed.length, 0)

    seal(dir, manifest, true)
    const status = await loader.loadPack(dir)
    assert.equal(status.mcpServerId, 'plugin_local-mcp')
    assert.deepEqual(status.permissions, [])
    const [config] = observed
    assert.equal(config.sandbox, 'seatbelt')
    assert.equal(config.allowNetwork, false)
    assert.equal(config.readOnly, true)
    assert.notEqual(config.cwd, dir)
    assert.equal(existsSync(join(config.cwd, 'bundled.mjs')), false)
    assert.equal(toolPlane.getDescriptor(tool).defaultPolicy, 'require_approval')
    assert.equal(hub.get(tool).requiresApproval, true)
    await loader.disablePack(id)
    assert.equal(hub.get(tool), undefined)
    assert.equal(toolPlane.getDescriptor(tool), undefined)
    assert.equal(existsSync(config.cwd), false)

    const granted = new ScenarioLoader({ ...options, pluginGrants: {
      [id]: { ...grant, permissions: ['tools', 'network'], allowedDomains: ['fixture.invalid'], allowedMcpArgs: ['--serve'] },
    } })
    try {
      seal(dir, { ...manifest, tools: { mcp: [{ ...server, sandbox: 'srt', args: ['--serve'] }] } })
      assert.deepEqual((await granted.loadPack(dir)).permissions, ['tools', 'network'])
      const scoped = observed.at(-1)
      assert.equal(scoped.readOnly, true)
      assert.equal(scoped.allowNetwork, true)
      assert.deepEqual(scoped.allowedDomains, ['fixture.invalid'])
      assert.equal(scoped.sandbox, 'seatbelt')
      assert.throws(() => buildMcpStdioSpawnSpec(scoped, { baseEnv: {} }), /authenticated egress broker/)
      assert.equal(toolPlane.getDescriptor(tool).defaultPolicy, 'always_allow')
    } finally {
      await granted.closeAll()
    }
    assert.equal(executions(), before)
    assert.deepEqual(hub.configuredServers, [])
    seal(dir, manifest)
    const scan = new ScenarioLoader({ ...options, pluginGrants: { [id]: grant } })
    const [result] = await Promise.all([scan.loadAll(), scan.closeAll()])
    assert.deepEqual(result.loaded, [id])
    assert.deepEqual(scan.listPacks(), [])
    assert.deepEqual(hub.configuredServers, [])
    assert.equal(toolPlane.getDescriptor(tool), undefined)
  } finally {
    await loader.closeAll()
    await hub.close()
  }
}

try {
  await workers()
  console.log('Worker verification passed. Strict schema, trust, grants, signed files, reload and cleanup.')
  await declarative()
  console.log('Declarative MCP verification passed. Host command, arguments, sandbox, broker, approval and cleanup.')
} finally {
  rmSync(root, { recursive: true, force: true })
}
