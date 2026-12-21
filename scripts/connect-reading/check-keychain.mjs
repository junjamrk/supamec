// macOS only. All data belongs to a fresh, private fixture directory. The
// parent retains both random passwords in memory while the client restarts.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { ProviderKeychain } from '../../core/model/provider-keychain.ts'

async function checkKeychain() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  assert(process.env.HOME && process.env.MEC_STATE_DIR)
  assert.equal(process.platform, 'darwin')
  process.umask(0o077)

  if (process.argv[2] === '--read-back') {
    const { stateDir, target, account, secret } = JSON.parse(readFileSync(0, 'utf8'))
    const reader = new ProviderKeychain(stateDir, target)
    for (let i = 0; i < 24; i++) {
      if (reader.get(account) !== secret) process.exit(1)
    }
  } else {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'provider-keys-')))
    const stateDir = join(root, 'state')
    const secondDir = join(root, 'other')
    mkdirSync(stateDir)
    mkdirSync(secondDir)
    const random = () => randomBytes(32).toString('hex')
    const target = { path: join(root, 'fixture.keychain'), password: random() }
    const secret = random()
    const replacement = random()
    const account = random()
    const other = random()
    const wrong = random()
    const sensitive = [secret, replacement, wrong, target.password].flatMap(s => [s, Buffer.from(s).toString('base64')])
    const clean = data => assert(sensitive.every(s => !data.includes(s)), 'Private value found outside the pipe')
    const files = () => readdirSync(root).filter(name => name.includes('.keychain'))
    function inspect(dir) {
      let count = 0
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) count += inspect(path)
        if (entry.isFile()) {
          clean(readFileSync(path))
          count++
        }
      }
      return count
    }

    const deny = callback => assert.throws(callback, /Provider keychain unavailable/)
    const store = new ProviderKeychain(stateDir, target)
    deny(() => new ProviderKeychain(stateDir).has(account))
    deny(() => new ProviderKeychain(stateDir, { ...target, path: join(root, 'login.keychain') }).put(account, secret))
    deny(() => new ProviderKeychain(stateDir, { ...target, path: join(root, 'other.store') }).put(account, secret))
    deny(() => new ProviderKeychain(stateDir, { ...target, password: '' }).put(account, secret))
    deny(() => store.get('bad-account'))
    deny(() => store.put(account, ''))
    assert(!store.has(account) && store.get(account) === undefined)
    store.remove(account)
    assert.deepEqual(files(), [])
    console.log('PASS isolated mode requires a named private target. No keychain created on has/get/remove.')

    store.put(account, secret)
    assert(files().length > 0)
    assert(store.has(account) && store.get(account) === secret)
    const unauthorized = new ProviderKeychain(stateDir, { ...target, password: wrong })
    deny(() => unauthorized.get(account))
    deny(() => unauthorized.put(account, replacement))
    deny(() => unauthorized.remove(account))
    assert(store.get(account) === secret)
    console.log('PASS rejected wrong password for read, overwrite and delete. Original item intact.')
    const otherStore = new ProviderKeychain(secondDir, target)
    assert(!otherStore.has(account) && otherStore.get(account) === undefined)
    store.put(other, secret)
    store.put(account, replacement)
    assert(store.get(account) === replacement && store.get(other) === secret)
    const scanned = inspect(root)
    assert(scanned > 0)
    console.log('PASS add, find, update and isolate state and accounts. No plaintext detected in', scanned, 'files.')

    const peer = spawn(process.execPath, [import.meta.filename, '--read-back'], {
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000,
    })
    const closed = once(peer, 'close')
    const output = []
    peer.stdout.on('data', part => output.push(part))
    peer.stderr.on('data', part => output.push(part))
    peer.stdin.end(JSON.stringify({ stateDir, target, account, secret: replacement }))
    let helperSnapshots = 0
    while (peer.exitCode === null && peer.signalCode === null) {
      // Only inspect our worker and its own child. Never collect the user's
      // process arguments, and never pass a search term to grep or ps.
      const found = spawnSync('/usr/bin/pgrep', ['-P', String(peer.pid)], { encoding: 'utf8' })
      const pids = [peer.pid, ...found.stdout.trim().split('\n').filter(pid => /^\d+$/u.test(pid))]
      const ps = spawnSync('/bin/ps', ['eww', '-p', pids.join(','), '-o', 'command='], { encoding: 'utf8' })
      clean(ps.stdout)
      if (ps.stdout.includes('supamec-provider-keychain') && ps.stdout.includes('--temporary')) helperSnapshots++
      await delay(10)
    }
    assert.equal((await closed)[0], 0)
    assert(helperSnapshots > 0)
    clean(Buffer.concat(output))
    assert.equal(output.length, 0)
    console.log('PASS new client read-back, no raw data in child logs, ps arguments or environment. Helper snapshots:', helperSnapshots)

    store.remove(account)
    store.remove(account)
    assert(!store.has(account) && store.get(account) === undefined && store.get(other) === secret)
    store.remove(other)
    assert(!store.has(other))
    const alias = join(root, 'alias.keychain')
    symlinkSync(target.path, alias)
    deny(() => new ProviderKeychain(stateDir, { ...target, path: alias }).put(account, secret))
    assert(!store.has(account))
    inspect(root)
    console.log('PASS deletion verified by fresh processes. Symlink target refused. No login keychain tested.')

    // Exercise the exact relative bundle layout without running the installer
    // or signing anything. Pointing at another valid executable must fail too.
    const repo = join(import.meta.dirname, '../..')
    const contents = join(root, 'test.app', 'Contents')
    const app = join(contents, 'Resources/core-runtime/app')
    const module = join(app, 'core/model/provider-keychain.ts')
    const name = 'supamec-provider-keychain'
    const debug = join(repo, 'clients/supamec-mac/.build/debug', name)
    const bundled = join(contents, 'MacOS', name)
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    mkdirSync(join(app, 'core/model'), { recursive: true })
    copyFileSync(debug, bundled)
    copyFileSync(join(repo, 'core/model/provider-keychain.ts'), module)
    copyFileSync(join(repo, 'package.json'), join(app, 'package.json'))
    symlinkSync(join(repo, 'node_modules'), join(app, 'node_modules'))
    const assembly = await import(pathToFileURL(module).href)
    const client = new assembly.ProviderKeychain(stateDir, { ...target, path: join(root, 'bundle.keychain-db') })
    process.env.MEC_BUNDLED_CORE = '1'
    try {
      deny(() => client.has(account))
      process.env.MEC_PROVIDER_HELPER = debug
      deny(() => client.has(account))
      process.env.MEC_PROVIDER_HELPER = bundled
      assert(!client.has(account))
      client.put(account, secret)
      assert(client.get(account) === secret)
      client.remove(account)
      assert(!client.has(account))
    } finally {
      delete process.env.MEC_BUNDLED_CORE
      delete process.env.MEC_PROVIDER_HELPER
    }
    inspect(root)
    console.log('PASS staged Mac bundle: fixed helper path required, alternate names rejected, temporary item round-trip.')
  }
}

if (import.meta.main) await checkKeychain()
