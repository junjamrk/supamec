// Dedicated child process for checks which must exercise a daemon's own routers.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export async function isolate({ allow = [], metered = false } = {}) {
  process.umask(0o077)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reading-core-')))
  const home = join(root, 'home'), stateDir = join(root, 'state'), bin = join(root, 'bin'), workspace = join(root, 'workspace')
  for (const path of [home, stateDir, bin, workspace]) mkdirSync(path)
  if (process.env.MEC_TEST_LOOPBACK_PI === '1' && allow.length) {
    const { installLoopbackPi, meteredFixture } = await import('../twin-direction/loopback-pi.mjs')
    const bridge = metered ? await meteredFixture() : undefined
    installLoopbackPi(bin, bridge ? [...allow, bridge] : allow, bridge)
  }
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, { HOME: home, MEC_STATE_DIR: stateDir, PATH: bin, TMPDIR: root, MEC_NETWORK_DISABLED: '1',
    CODEX_HOME: join(home, '.codex'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  process.chdir(workspace)
  const ports = new Set(allow.map(url => Number(new URL(url).port)))
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0]
    assert(options?.host === '127.0.0.1' && ports.has(Number(options.port)), 'Unexpected connection')
    return connect.apply(this, args)
  }
  const { createSuperAgentDaemon } = await import('../../core/main.ts')
  const { InMemoryTestVault } = await import('../../core/security/vault.ts')
  const { defaultSystemBlockContent, PRIVATE_SYSTEM_FILES, WORK_SYSTEM_FILES } = await import('../../core/knowledge/memfs-guards.ts')
  writeFileSync(join(bin, 'git'), '#!/bin/sh\n[ "$1" = -C ] || exit 1\ncase "$3" in config) [ "$4" = --get-regexp ] || exit 1 ;; rev-parse) [ "$4" = --verify ] || exit 1 ;; *) exit 1 ;; esac\nexec /usr/bin/git "$@"\n', {mode:0o700})
  function prepareBrains(paths) {
    for (const [brain, dir] of Object.entries({ work: paths.workBrainDir, private: paths.privateBrainDir })) {
      if (existsSync(join(dir, ".git"))) continue
      for (const path of ['.git/refs/heads', '.git/objects', 'system']) mkdirSync(join(dir, path), { recursive: true })
      writeFileSync(join(dir, '.git/HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(dir, '.git/config'), '[user]\nname = Demo\nemail = demo@example.invalid\n')
      writeFileSync(join(dir, '.gitignore'), 'index/\n')
      for (const name of ['MEMORY', 'SOUL', 'ARCHIVE']) writeFileSync(join(dir, name + '.md'), '# ' + name + '\n')
      const files = brain === 'work' ? WORK_SYSTEM_FILES : [...PRIVATE_SYSTEM_FILES, 'system/style-playbook.md']
      for (const file of files) writeFileSync(join(dir, file), defaultSystemBlockContent(brain, file))
    }
  }
  
  const token = randomBytes(32).toString('hex')
  let daemon, url
  async function start(options = {}) {
    const { config, ...other } = options
    daemon = createSuperAgentDaemon({
      liveCliMode: false, token, profile: 'minimal', packs: [], sourceAdapters: [], connectors: {},
      versionBrainPages: false, ...other,
      config: {
        owner: 'reading-test', tenant: 'lab', apiPort: 0, stateDir, observeOnly: true,
        packs: { enabled: [] }, capabilities: { write: false }, egress: { allowedDomains: [], tlsMitm: false },
        runtime: { workspaceDir: workspace, watchWorkspace: false, runCanaryProbeOnSpawn: false },
        knowledge: { dreamIntervalMs: 0 }, ...config,
      },
    })
    assert(daemon.vault instanceof InMemoryTestVault)
    assert.equal(daemon.paths.stateDir, stateDir)
    prepareBrains(daemon.paths)
    url = await daemon.start()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
    ports.add(Number(new URL(url).port))
    return daemon
  }
  async function stop() {
    if (!daemon) return
    await daemon.stop()
    if (url) ports.delete(Number(new URL(url).port))
    daemon = undefined
  }
  async function api(path, method = 'GET', body, expected = 200) {
    assert(!path.includes('://') && !path.startsWith('/'))
    const res = await fetch(url + '/api/' + path, {
      method, headers: { 'X-MEC-Token': token, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(20000), body: body && JSON.stringify(body),
    })
    const text = await res.text()
    assert.equal(res.status, expected, method + ' ' + path + ' returned ' + res.status)
    return text ? JSON.parse(text) : null
  }
  const rows = (sql, ...params) => {
    const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { readOnly: true, timeout: 5000 })
    try { return db.prepare(sql).all(...params) } finally { db.close() }
  }
  return { root, bin, home, workspace, stateDir, start, api, rows, stop }
}
