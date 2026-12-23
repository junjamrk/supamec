import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { ProgramDirectory } from '../runtime/programs.ts'
import { installProgram, managedCommand } from '../runtime/programs/install.ts'

const darwin = process.platform === 'darwin'
const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64'

const CODEX_STUB = `#!/bin/sh
set -eu
case "\${1:-}" in
--version) echo 'codex 0.180.0' ;;
login) if [ "\${2:-}" = status ]; then echo 'not logged in' >&2; exit 1; else exit 7; fi ;;
*) exit 1 ;;
esac
`

function isolated(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-directory-')))
  const previous = { HOME: process.env.HOME, MEC_STATE_DIR: process.env.MEC_STATE_DIR, PATH: process.env.PATH }
  t.after(() => {
    Object.assign(process.env, previous)
    rmSync(root, { recursive: true, force: true })
  })
  for (const name of ['home', 'state', 'bin']) mkdirSync(join(root, name))
  const state = join(root, 'state')
  process.env.HOME = join(root, 'home')
  process.env.MEC_STATE_DIR = state
  process.env.PATH = join(root, 'bin')
  const script = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body, { mode: 0o700, flag: 'wx' })
  }
  return { root, state, script }
}

/** 只放进产品自己的目录，命令不进 PATH，探测只能从 stateDir 找到它。 */
async function installed(state: string, id: 'codex' | 'pi', script: (path: string, body: string) => void) {
  const dest = join(state, 'programs', id)
  const files = id === 'codex'
    ? { ['@openai/codex-darwin-' + process.arch + '/vendor/' + cpu + '-apple-darwin/bin/codex']: CODEX_STUB,
        '@agentclientprotocol/codex-acp/dist/index.js': '' }
    : { '@earendil-works/pi-coding-agent/dist/bundle/cli.js': '', 'pi-acp/dist/index.js': '' }
  for (const [target, body] of Object.entries(files)) script(join(dest, 'node_modules', target), body)
  await installProgram(state, id, true)
  return dest
}

describe('本机程序目录', () => {
  it('只装在产品目录里的程序，登录命令可以直接运行', { skip: !darwin }, async t => {
    const { state, script } = isolated(t)
    await installed(state, 'codex', script)
    const directory = new ProgramDirectory({ stateDir: state, isolated: true, bundled: false, reconcile() {} })
    await directory.refresh()
    const status = directory.list().find(program => program.id === 'codex')
    assert.equal(status?.state, 'signed_out')
    const command = status.action?.command
    assert.ok(command)
    const run = spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.equal(run.status, 7, '登录命令没有运行起来：' + command + ' · ' + run.stderr)
  })

  it('Node 换了位置后重装会重写启动文件，而不是拒绝覆盖', { skip: !darwin }, async t => {
    const { root, state, script } = isolated(t)
    const dest = await installed(state, 'pi', script)
    const command = join(dest, 'bin', 'pi')
    assert.equal(managedCommand(state, 'pi'), command)
    writeFileSync(command, readFileSync(command, 'utf8').replaceAll(process.execPath, join(root, 'moved', 'node')),
      { mode: 0o700 })
    assert.equal(managedCommand(state, 'pi'), undefined)
    await installProgram(state, 'pi', true)
    assert.equal(managedCommand(state, 'pi'), command)
    assert.equal(managedCommand(state, 'pi-acp'), join(dest, 'bin', 'pi-acp'))
  })
})
