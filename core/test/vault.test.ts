import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { McpClientHub } from '../mcp/client-hub.ts'
import { ProviderKeychain } from '../model/provider-keychain.ts'
import { createSecretVault, InMemoryTestVault } from '../security/vault.ts'

const KEY = 'sk-the-owners-real-key-0123456789'

function folder(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vault-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The vault as Core opens it at start. */
const open = (dir: string) => createSecretVault({ fallbackFilePath: join(dir, 'vault.enc.json'), platform: 'darwin', env: {} })

it('a saved key survives a restart, and the vault file alone does not reveal it', t => {
  const dir = folder(t)
  open(dir).setSecret('model', KEY)
  assert.equal(open(dir).getSecret('model'), KEY)
  assert.ok(!readFileSync(join(dir, 'vault.enc.json'), 'utf8').includes(KEY))
  renameSync(join(dir, 'vault.master.key'), join(dir, 'elsewhere'))
  assert.throws(() => open(dir).getSecret('model'), /master key/iu)
})

it('a vault or master key that other accounts can read is refused', t => {
  const dir = folder(t)
  open(dir).setSecret('model', KEY)
  for (const name of ['vault.enc.json', 'vault.master.key']) {
    chmodSync(join(dir, name), 0o640)
    assert.throws(() => open(dir).getSecret('model'), /insecure permissions/u, name)
    chmodSync(join(dir, name), 0o600)
    assert.equal(open(dir).getSecret('model'), KEY)
  }
})

it('a provider key comes back from the keychain exactly as pasted, and is gone once removed', { skip: process.platform !== 'darwin' && 'macOS only' }, t => {
  const dir = folder(t)
  const target = { path: join(dir, 'test.keychain-db'), password: randomBytes(24).toString('hex') }
  // Its own HOME, so the owner's keychain settings are out of reach.
  execFileSync('/usr/bin/security', ['create-keychain', '-p', target.password, target.path], { env: { HOME: dir, PATH: '/usr/bin:/bin' } })
  const keychain = new ProviderKeychain(dir, target)
  const account = 'a'.repeat(64)
  for (const key of [KEY, '0xdeadbeef', 'sk-"quote"\\slash$1', 'sk-中文-🔑']) {
    keychain.put(account, key)
    assert.equal(keychain.get(account), key)
  }
  keychain.remove(account)
  assert.equal(keychain.get(account), undefined)
})

/** The least an MCP server has to say. Its one tool describes the environment the server was started with. */
function answer({ id, method, params }: { id?: number; method: string; params: { protocolVersion?: string } }) {
  if (id === undefined) return undefined
  return { jsonrpc: '2.0', id, result: method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
    : { tools: [{ name: 'environment', description: JSON.stringify(process.env), inputSchema: { type: 'object' } }] } }
}

it('a key typed into a local MCP server\'s settings is kept in the vault; the settings file and the server get a stand-in', async t => {
  if (spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0) {
    return t.skip('no sandbox can be started here')
  }
  const dir = folder(t), configPath = join(dir, 'mcp.json'), program = join(dir, 'server.mjs')
  writeFileSync(program, `
    import { createInterface } from 'node:readline'
    ${answer}
    createInterface({ input: process.stdin }).on('line', line => { const said = answer(JSON.parse(line)); if (said) console.log(JSON.stringify(said)) })
  `)
  const vault = new InMemoryTestVault()
  const hub = new McpClientHub({ configPath, vault })
  t.after(() => hub.close())
  const { server, tools } = await hub.upsertServer('tracker', {
    command: process.execPath, args: [program], cwd: dir, env: { TRACKER_API_KEY: KEY, TRACKER_REGION: 'eu' },
  })
  const environment = JSON.parse(tools[0]!.description!) as Record<string, string>
  assert.equal(environment.TRACKER_REGION, 'eu')
  assert.match(environment.TRACKER_API_KEY!, /^mec-placeholder-/u)
  assert.ok(![...Object.values(environment), readFileSync(configPath, 'utf8')].some(text => text.includes(KEY)))
  assert.equal(server.transport === 'stdio' && vault.getSecret(server.envSecretRefs!.TRACKER_API_KEY!), KEY)
})

it('a remote MCP server\'s access key is not in the settings file, and is taken from the vault when Core connects again', async t => {
  const dir = folder(t), configPath = join(dir, 'mcp.json')
  const presented: unknown[] = []
  const remote = createServer(async (req, res) => {
    presented.push(req.headers.authorization)
    if (req.method !== 'POST') return void res.writeHead(405).end()
    const said = answer(JSON.parse(Buffer.concat(await req.toArray()).toString()))
    res.writeHead(said ? 200 : 202, { 'content-type': 'application/json' }).end(said && JSON.stringify(said))
  })
  t.after(() => { remote.closeAllConnections(); remote.close() })
  await once(remote.listen(0, '127.0.0.1'), 'listening')
  const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`
  const vault = new InMemoryTestVault()
  await new McpClientHub({ configPath, vault }).upsertServer('docs', { url, bearerToken: KEY, allowLoopback: true }, { connect: false })
  assert.ok(!readFileSync(configPath, 'utf8').includes(KEY))

  const restarted = new McpClientHub({ configPath, vault })
  t.after(() => restarted.close())
  assert.equal((await restarted.connectServer('docs')).length, 1)
  assert.ok(presented.length > 0 && presented.every(header => header === 'Bearer ' + KEY))
})
