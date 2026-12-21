// Exercise a locally installed CLI over stdio. No credentials, login, external network or model turns.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

export async function readCli({ workspace: cwd, stateDir }, binary, install = false) {
  assert.equal(process.platform, 'darwin')
  const exe = realpathSync(binary)
  assert.equal(basename(exe), 'codex')
  const root = dirname(stateDir)
  assert.match(basename(root), /^supamec-demo-[\w-]+$/)
  const home = join(root, 'home')
  const tmp = join(root, 'cli-temp')
  mkdirSync(tmp, { recursive: true })
  for (const dir of [home, tmp, cwd, stateDir]) {
    assert.equal(dirname(dir), root)
    assert.equal(realpathSync(dir), dir)
  }
  const env = {
    HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: tmp, PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', CODEX_SANDBOX_NETWORK_DISABLED: '1',
  }
  const quote = value => {
    assert(!/[\x00-\x1f"\\]/u.test(value))
    return JSON.stringify(value)
  }
  const profile = `(version 1)
(deny default)
(allow process-exec (literal ${quote(exe)}))
(allow sysctl-read)
(allow file-read* (subpath "/Library/Preferences") (subpath "/Library/Managed Preferences"))
(allow user-preference-read (preference-domain "com.openai.codex") (preference-domain "com.openai.codex-cli"))
(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center") (ipc-posix-name-prefix "apple.cfprefs."))
(allow mach-lookup (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.system.DirectoryService.libinfo_v1") (global-name "com.apple.system.opendirectoryd.libinfo")
  (local-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.system.notification_center"))
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow file-read-metadata)
(allow file-read* (literal "/") (subpath "/private/var/db/dyld") (literal ${quote(exe)})
  (subpath "/usr/lib") (subpath "/System") (subpath "/dev") (subpath "/private/etc") (subpath "/usr/share")
  (subpath ${quote(home)}) (subpath ${quote(cwd)}) (subpath ${quote(tmp)}))
(allow file-write* (subpath ${quote(tmp)}) (subpath ${quote(home)}) (literal "/dev/null"))
(deny network*)`
  const dir = join(home, '.codex', 'skills', 'ledger-inspector')
  const path = join(dir, 'SKILL.md')
  if (install) {
    assert.equal(realpathSync(dirname(dir)), dirname(dir))
    mkdirSync(dir, { mode: 0o700 })
    const source = join(tmp, 'SKILL.md')
    writeFileSync(source, [
      '---', 'name: ledger-inspector', 'description: Verify the latest revision of a local report.', '---', '',
      'Read the ledger, group by ID and flag missing versions. Never modify the input.', '',
    ].join('\n'), { flag: 'wx', mode: 0o600 })
    assert.equal(spawnSync('/usr/bin/install', ['-m', '600', source, path], { cwd: tmp, env }).status, 0)
  }

  const proc = spawn('/usr/bin/sandbox-exec', ['-p', profile, exe, 'app-server', '--stdio'], {
    env, cwd, timeout: 15000, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = once(proc, 'close')
  const send = msg => proc.stdin.write(JSON.stringify(msg) + '\n')
  const list = () => send({ id: 4, method: 'skills/list', params: { cwds: [cwd], forceReload: true } })
  const enable = (id, enabled) => send({ id, method: 'skills/config/write', params: { path, enabled } })
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'local_reader', version: '1.0.0' } } })
    for await (const line of createInterface({ input: proc.stdout })) {
      const msg = JSON.parse(line)
      assert(!msg.error, 'CLI refused the offline skill request')
      if (msg.id === 1) {
        send({ method: 'initialized' })
        if (install) enable(2, false)
        else list()
      } else if (msg.id === 2) {
        assert.equal(msg.result.effectiveEnabled, false)
        enable(3, true)
      } else if (msg.id === 3) {
        assert.equal(msg.result.effectiveEnabled, true)
        list()
      } else if (msg.id === 4) {
        assert.equal(msg.result.data.length, 1)
        const data = msg.result.data[0]
        assert.equal(data.errors.length, 0)
        return data.skills.filter(s => s.scope === 'user' && s.enabled && s.path.startsWith(home + '/'))
          .map(s => ({ name: s.name, path: s.path.replace(home, '~') }))
      }
    }
    throw Error('CLI exited before responding')
  } finally {
    proc.stdin.end()
    proc.kill()
    await closed
  }
}
