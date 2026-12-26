import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, renameSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { McpClientHub } from '../mcp/client-hub.ts'
import { ProviderKeychain, vaultKeychain } from '../model/provider-keychain.ts'
import { createSecretVault, HeadlessFileVault, InMemoryTestVault, type MasterKeychain } from '../security/vault.ts'
import { noLoopback, noSandbox } from './runner-limits.ts'

const KEY = 'sk-the-owners-real-key-0123456789'

function folder(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vault-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A keychain of its own, in a HOME of its own, so the owner's keychain is out of reach. */
function temporaryKeychain(dir: string) {
  const target = { path: join(dir, 'test.keychain-db'), password: randomBytes(24).toString('hex') }
  execFileSync('/usr/bin/security', ['create-keychain', '-p', target.password, target.path], { env: { HOME: dir, PATH: '/usr/bin:/bin' } })
  return target
}

/** The vault as Core opens it at start on a Mac. Without a keychain, as every start before the key moved there. */
const open = (dir: string, masterKeychain?: MasterKeychain) =>
  createSecretVault({ fallbackFilePath: join(dir, 'vault.enc.json'), platform: 'darwin', env: {}, masterKeychain })
const keyFile = (dir: string) => existsSync(join(dir, 'vault.master.key'))

it('a saved key survives the move of the master key to the keychain, and the files left on disk cannot reveal it', { skip: process.platform !== 'darwin' && 'macOS only' }, t => {
  const dir = folder(t)
  open(dir).setSecret('model', KEY)
  const keychain = vaultKeychain(dir, temporaryKeychain(dir))
  assert.equal(open(dir, keychain).getSecret('model'), KEY)
  assert.equal(keyFile(dir), false, 'the master key is no longer beside the vault')
  assert.equal(open(dir, keychain).getSecret('model'), KEY, 'after a restart')
  assert.ok(!readFileSync(join(dir, 'vault.enc.json'), 'utf8').includes(KEY))
  assert.throws(() => open(dir).getSecret('model'), /master key/iu)
})

it('a moved vault opens in the same keychain and a new vault at the old location is independent', { skip: process.platform !== 'darwin' }, t => {
  const root = folder(t)
  const target = temporaryKeychain(root)
  const old = join(root, 'before'), moved = join(root, 'after')
  mkdirSync(old)
  open(old).setSecret('model', KEY)
  assert.equal(open(old, vaultKeychain(old, target)).getSecret('model'), KEY)
  renameSync(old, moved)
  mkdirSync(old)
  open(old, vaultKeychain(old, target)).setSecret('model', 'different')
  assert.equal(open(moved, vaultKeychain(moved, target)).getSecret('model'), KEY)
  const vault = new HeadlessFileVault({ filePath: join(moved, 'vault.enc.json'), keychain: vaultKeychain(moved, target) })
  vault.prepareDowngrade()
  vault.prepareDowngrade()
  assert.equal(open(moved).getSecret('model'), KEY)
  open(moved).setSecret('model', 'edited in older version')
  assert.equal(open(moved, vaultKeychain(moved, target)).getSecret('model'), 'edited in older version')
  assert.equal(keyFile(moved), false)
  assert.equal(open(old, vaultKeychain(old, target)).getSecret('model'), 'different')
})

it('restoring a legacy vault into a directory with a stale identifier cannot lock the other vault', { skip: process.platform !== 'darwin' }, t => {
  const root = folder(t), target = temporaryKeychain(root)
  const first = join(root, 'first'), restored = join(root, 'restored')
  mkdirSync(first)
  mkdirSync(restored)
  open(first, vaultKeychain(first, target)).setSecret('one', 'first')
  open(restored).setSecret('two', 'second')
  writeFileSync(join(restored, 'vault.keychain.id'), readFileSync(join(first, 'vault.keychain.id')), { mode: 0o600 })
  assert.equal(open(restored, vaultKeychain(restored, target)).getSecret('two'), 'second')
  assert.equal(open(first, vaultKeychain(first, target)).getSecret('one'), 'first')
  assert.equal(keyFile(restored), false)
  assert.equal(open(restored, vaultKeychain(restored, target)).getSecret('two'), 'second')
})

it('a move of the master key that is cut off or refused loses nothing, and the next start finishes it', t => {
  const fail = () => { throw new Error('unavailable') }
  const cutOff: Record<string, (kept: { key?: string }) => MasterKeychain> = {
    'no keychain': () => ({ get: fail, put: fail }),
    'before the copy': kept => ({ get: () => kept.key, put: fail }),
    'after the copy': kept => ({ get: () => kept.key, put: key => { kept.key = key; fail() } }),
    'damaged copy': kept => ({ get: () => kept.key, put: key => { kept.key = key.replace(/^./u, first => first === '0' ? '1' : '0') } }),
  }
  for (const [when, broken] of Object.entries(cutOff)) {
    const dir = folder(t), kept: { key?: string } = {}
    const working: MasterKeychain = { get: () => kept.key, put: key => { kept.key = key } }
    open(dir).setSecret('model', KEY)
    assert.equal(open(dir, broken(kept)).getSecret('model'), KEY, when)
    assert.ok(keyFile(dir), when)
    assert.equal(open(dir, working).getSecret('model'), KEY, when)
    assert.ok(!keyFile(dir), when)
    // Moved, and then a start without the keychain: no new key may take the place of the one that opens the vault.
    assert.throws(() => open(dir, cutOff['no keychain']!(kept)).setSecret('model', 'other'), /keychain/u)
    assert.equal(open(dir, working).getSecret('model'), KEY, when)
  }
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
  const keychain = new ProviderKeychain(dir, temporaryKeychain(dir))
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

it('a key typed into a local MCP server\'s settings is kept in the vault; the settings file and the server get a stand-in', { skip: noSandbox }, async t => {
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
  if (await noLoopback(t)) return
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
