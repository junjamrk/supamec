import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Simulate only the process boundary. No Core, network, desktop helper or user settings.
for (const mode of ['--observe-default', '--observe-only', '--live']) {
  const home = mkdtempSync(join(tmpdir(), 'desktop smoke-'))
  const bin = join(home, 'bin')
  const state = join(home, 'state')
  const app = join(home, 'dist/SupaMec.app/Contents/MacOS')
  const scripts = join(home, 'scripts')
  const client = join(home, 'clients/supamec-mac')
  const helper = join(app, 'supamec-computer-use')
  for (const path of [app, bin, scripts, join(client, 'Sources')]) mkdirSync(path, { recursive: true })
  const stub = (path, commands) => writeFileSync(path, '#!/bin/bash\nset -eu\n' + commands + '\n', { mode: 0o700, flag: 'wx' })
  copyFileSync(new URL('../run-desktop.bash', import.meta.url), join(scripts, 'run-desktop.bash'))
  writeFileSync(join(client, 'Package.swift'), '')
  stub(join(bin, 'curl'), '[[ -f "$HOME/ready" ]]')
  stub(join(bin, 'node'), `[[ "$1" == "$HOME/core/main.ts" ]]
printf '%s\\n' "$@" > "$HOME/args"
printf '%s' "$MEC_COMPUTER_HELPER" > "$HOME/helper"
touch "$HOME/ready"
exec /bin/sleep 8`)
  stub(helper, 'touch "$HOME/invoked"; exit 1')
  stub(join(app, 'SupaMecMac'), `[[ "$1" == "--core" && "$2" == "http://127.0.0.1:8766" ]]
[[ "$MEC_STATE_DIR" == "$HOME/state" && ! -e "$HOME/invoked" ]]`)
  execFileSync('/bin/bash', [join(scripts, 'run-desktop.bash'), ...(mode === '--observe-default' ? [] : [mode])], {
    cwd: home, timeout: 6000, env: { HOME: home, MEC_CORE_TOKEN: 'fixture', MEC_STATE_DIR: state,
      MEC_COMPUTER_HELPER: '/unused', PATH: bin + ':/usr/bin:/bin' },
  })
  const args = readFileSync(join(home, 'args'), 'utf8').trimEnd().split('\n')
  assert.deepEqual(args, [join(home, 'core/main.ts'), '--port', '8766', '--state-dir', state, mode])
  assert.equal(readFileSync(join(home, 'helper'), 'utf8'), mode === '--live' ? helper : '')
  console.log('PASS', mode, 'executable selection, isolated workspace and a path with spaces')
}
