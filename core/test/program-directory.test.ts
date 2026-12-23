import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { HarnessEngine } from '../harness/engine.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { AcpRuntimeAdapter, type AcpAgentConfig } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { ProgramDirectory } from '../runtime/programs.ts'
import { installProgram, managedCommand } from '../runtime/programs/install.ts'
import { Store } from '../storage/store.ts'

const darwin = process.platform === 'darwin'
const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64'

const ACP_AGENT = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method) appendFileSync(process.env.MOCK_LOG, msg.method + ' ' + (msg.params?.sessionId ?? '') + '\\n')
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'native-1' } })
  if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: msg.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BUG-1, BUG-2, BUG-3' } } } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ id: msg.id, result: {} })
})
`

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

function harnessStore(t: TestContext, dir: string) {
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => { store.close() })
  ensureHarnessV3Schema(store.rawDb)
  return new HarnessStore(store.rawDb)
}

describe('本机程序目录', () => {
  it('Codex 助手保留原生会话，续问接着同一条线索', { skip: !darwin }, async t => {
    const { root, script } = isolated(t)
    const agent = join(root, 'agent.mjs')
    const log = join(root, 'acp.log')
    writeFileSync(agent, ACP_AGENT)
    writeFileSync(log, '')
    script(join(root, 'bin', 'codex'), CODEX_STUB.replace('exit 7', 'exit 0').replace("echo 'not logged in' >&2; exit 1", 'exit 0'))
    script(join(root, 'bin', 'codex-acp'),
      '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(agent) + ' "$@"\n')
    let codex: (AcpAgentConfig & { ephemeral?: boolean }) | undefined
    const directory = new ProgramDirectory({
      isolated: true, bundled: false,
      reconcile(_, agents) { codex = agents.find(entry => entry.id === 'acp:codex') },
    })
    await directory.refresh()
    assert.ok(codex, '探测到 Codex 助手')

    const registry = new RuntimeRegistry()
    registry.register(new AcpRuntimeAdapter({ ...codex, env: { ...codex.env, MOCK_LOG: log } }))
    const engine = new HarnessEngine({ store: harnessStore(t, root), runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
    const { run } = engine.startRun({ owner: 'owner', title: 'codex' })
    const spawned = await engine.spawn({
      runId: run.runId, mode: 'single', runtimeId: 'acp:codex', sandboxTier: 'seatbelt_rw', cwd: root,
      role: 'coder', prompt: '列出三个缺陷', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
    })
    const sessionId = spawned.sessions[0]!.sessionId
    assert.equal(await engine.waitForSessionIdle(sessionId, 8_000), true)
    await engine.steerSession(sessionId, '现在修第二个', 'steer')
    assert.equal(await engine.waitForSessionIdle(sessionId, 8_000), true)
    const methods = readFileSync(log, 'utf8').trim().split('\n')
    assert.equal(methods.filter(line => line.startsWith('session/new')).length, 1, '续问另开了线索：' + methods.join('、'))
    assert.ok(methods.includes('session/load native-1'), '续问没有载入原生会话：' + methods.join('、'))
  })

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
