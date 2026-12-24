import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

test('desktop launcher normalizes the entire environment before parsing options or starting children', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop launch & '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of ['scripts/dev-desktop.sh', 'scripts/run-desktop.bash', 'core/bootstrap/legacy-compat.ts']) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    copyFileSync(new URL('../../' + path, import.meta.url), join(root, path))
  }
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'clients/supamec-mac/Sources'), { recursive: true })
  writeFileSync(join(root, 'clients/supamec-mac/Package.swift'), '')
  const app = join(root, 'dist/SupaMec.app/Contents/MacOS/SupaMecMac')
  mkdirSync(dirname(app), { recursive: true })
  const snapshot = `
    import { writeFileSync } from 'node:fs'
    const snapshot = {
      args: process.argv.slice(2),
      helper: process.env.MEC_COMPUTER_HELPER,
      tokenMatches: process.env.MEC_CORE_TOKEN === process.env.EXPECTED_TOKEN,
      hasOldName: Object.keys(process.env).some(key => key.startsWith('AIU_')),
      stateDir: process.env.MEC_STATE_DIR,
      port: process.env.MEC_CORE_PORT,
    }
  `
  writeFileSync(join(root, 'core/main.ts'), snapshot + `
    writeFileSync(process.env.CAPTURE + '/daemon.json', JSON.stringify(snapshot))
    setInterval(() => {}, 60000)
  `)
  writeFileSync(app, '#!' + process.execPath + '\n' + snapshot + `
    writeFileSync(process.env.CAPTURE + '/app.json', JSON.stringify(snapshot))
    process.exit(23)
  `, { mode: 0o755 })
  const helper = join(dirname(app), 'supamec-computer-use')
  writeFileSync(helper, '#!/bin/bash\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(root, 'bin/curl'), '#!/bin/bash\n[[ -s "$CAPTURE/daemon.json" ]]\n', { mode: 0o755 })

  for (const canonical of [false, true]) {
    const capture = join(root, canonical ? 'canonical' : 'previous')
    mkdirSync(capture)
    const state = join(capture, 'selected state')
    const port = canonical ? '19802' : '19801'
    const token = canonical ? 'new-test-only' : 'old-test-only'
    const env = {
      PATH: [join(root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: root, CAPTURE: capture, EXPECTED_TOKEN: token,
      AIU_CORE_PORT: '19801', AIU_CORE_TOKEN: 'old-test-only',
      AIU_STATE_DIR: canonical ? join(capture, 'ignored') : state,
      ...(canonical ? { MEC_CORE_PORT: port, MEC_CORE_TOKEN: token, MEC_STATE_DIR: state } : {}),
    }
    const cliState = canonical ? join(capture, 'cli override') : state
    const cliPort = canonical ? '19803' : port
    const args = canonical ? ['--port', cliPort, '--state-dir', cliState, '--live'] : []
    const result = spawnSync('/bin/bash', [join(root, 'scripts/dev-desktop.sh'), ...args], {
      env, cwd: capture, timeout: 15_000, encoding: 'utf8',
    })
    assert.equal(result.status, 23, result.stderr)
    assert.equal(result.stderr.split('MEC_LEGACY_INPUT').length - 1, 1)
    assert.doesNotMatch(result.stdout + result.stderr, /(?:new|old)-test-only/)
    const daemon = JSON.parse(readFileSync(join(capture, 'daemon.json'), 'utf8'))
    const client = JSON.parse(readFileSync(join(capture, 'app.json'), 'utf8'))
    assert.deepEqual(daemon.args, ['--port', cliPort, '--state-dir', cliState, canonical ? '--live' : '--observe-default'])
    assert.equal(daemon.helper, canonical ? helper : '')
    assert.deepEqual(client.args, ['--core', 'http://127.0.0.1:' + cliPort])
    assert.equal(daemon.stateDir, state)
    assert.equal(client.stateDir, cliState)
    for (const child of [daemon, client]) {
      assert.equal(child.tokenMatches, true)
      assert.equal(child.hasOldName, false)
      assert.equal(child.port, port)
    }
  }
})
