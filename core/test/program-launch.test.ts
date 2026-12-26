import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HarnessFacade } from '../harness/facade.ts'
import { AcpRuntimeAdapter, type AcpAgentConfig } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { ProgramDirectory } from '../runtime/programs.ts'
import { installProgram, managedCommand } from '../runtime/programs/install.ts'
import { programLaunch, spawnCodexSubscription, spawnWithProtectedSettings } from '../runtime/programs/launch.ts'
import { Store } from '../storage/store.ts'
import { noSandbox } from './runner-limits.ts'

function home(t: TestContext, links = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-launch-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const owner = join(root, 'home')
  mkdirSync(owner)
  for (const name of ['.claude', '.codex']) {
    if (links) {
      mkdirSync(join(root, 'dotfiles', name), { recursive: true })
      symlinkSync(join(root, 'dotfiles', name), join(owner, name))
    } else mkdirSync(join(owner, name))
  }
  if (links) {
    writeFileSync(join(root, 'dotfiles', 'claude.json'), '{"real":1}')
    symlinkSync(join(root, 'dotfiles', 'claude.json'), join(owner, '.claude.json'))
  } else writeFileSync(join(owner, '.claude.json'), '{"real":1}')
  writeFileSync(join(owner, '.claude', 'settings.json'), '{"real":1}')
  writeFileSync(join(owner, '.codex', 'auth.json'), '{"token":"owner-login"}')
  return { root, owner }
}

async function sh(script: string, env: NodeJS.ProcessEnv, codexSubscription = false) {
  const launchFn = codexSubscription ? spawnCodexSubscription : spawnWithProtectedSettings
  const child = launchFn('/bin/sh', ['-c', script], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout?.on('data', part => { out += String(part) })
  child.stderr?.on('data', () => {})
  const [code] = await once(child, 'close')
  return { code: Number(code), out, wrapped: child.spawnfile === '/usr/bin/sandbox-exec' }
}

describe('程序启动保护', () => {
  it('Codex 订阅不外套沙盒，它自己的沙盒命令仍可运行', { skip: noSandbox }, async t => {
    const { owner } = home(t)
    const nested = '/usr/bin/sandbox-exec -p "(version 1)(allow default)" /bin/echo nested-ok'
    const codex = await sh(nested, { HOME: owner, CODEX_PATH: '/bin/echo', PATH: '/usr/bin:/bin' }, true)
    assert.equal(codex.wrapped, false)
    assert.equal(codex.code, 0)
    assert.match(codex.out, /nested-ok/u)
  })

  it('Codex 订阅读到本人自己的登录目录，没有安装标识也一样', { skip: noSandbox }, async t => {
    const { owner } = home(t)
    for (const id of [undefined, '0b6a3b0e-1111-4222-8333-444455556666']) {
      if (id) writeFileSync(join(owner, '.codex', 'installation_id'), id, { mode: 0o644 })
      const seen = await sh('cat "${CODEX_HOME:-$HOME/.codex}/auth.json"',
        { HOME: owner, CODEX_PATH: '/bin/echo', PATH: '/usr/bin:/bin' }, true)
      assert.equal(seen.code, 0)
      assert.match(seen.out, /owner-login/u)
    }
  })

  it('Codex 可以写自己的安装标识，刷新后的登录也能保存', { skip: noSandbox }, async t => {
    const { owner } = home(t)
    const write = await sh('echo refreshed > "$HOME/.codex/auth.json" && echo id > "$HOME/.codex/installation_id"',
      { HOME: owner, CODEX_PATH: '/bin/echo', PATH: '/usr/bin:/bin' }, true)
    assert.equal(write.code, 0)
    assert.match(readFileSync(join(owner, '.codex', 'auth.json'), 'utf8'), /refreshed/u)
  })

  for (const links of [false, true]) {
    it(`其他程序不能改本人的 Claude Code 与 Codex 设置${links ? '（软链接）' : ''}`, { skip: noSandbox }, async t => {
      const { owner } = home(t, links)
      const targets = ['.claude/settings.json', '.codex/auth.json', '.claude.json']
      for (const name of targets) {
        const attempt = await sh('echo altered > "$HOME/' + name + '"', { HOME: owner, PATH: '/usr/bin:/bin' })
        assert.equal(attempt.wrapped, true)
        assert.notEqual(attempt.code, 0, name + ' 仍然可写')
      }
      assert.equal(readFileSync(join(owner, '.claude', 'settings.json'), 'utf8'), '{"real":1}')
      assert.equal(readFileSync(join(owner, '.codex', 'auth.json'), 'utf8'), '{"token":"owner-login"}')
      assert.equal(readFileSync(join(owner, '.claude.json'), 'utf8'), '{"real":1}')
    })
  }

  it('目录里被链接出去的设置文件同样不可写', { skip: noSandbox }, async t => {
    const { root, owner } = home(t)
    mkdirSync(join(root, 'dotfiles'))
    writeFileSync(join(root, 'dotfiles', 'settings.json'), '{"real":1}')
    rmSync(join(owner, '.claude', 'settings.json'))
    symlinkSync(join(root, 'dotfiles', 'settings.json'), join(owner, '.claude', 'settings.json'))
    const attempt = await sh('echo altered > "$HOME/.claude/settings.json"', { HOME: owner, PATH: '/usr/bin:/bin' })
    assert.notEqual(attempt.code, 0)
    assert.equal(readFileSync(join(root, 'dotfiles', 'settings.json'), 'utf8'), '{"real":1}')
  })

  it('探测仍然在沙盒里启动', { skip: noSandbox }, t => {
    const { owner } = home(t)
    const launch = programLaunch('/bin/echo', ['hi'], owner)
    assert.equal(launch.command, '/usr/bin/sandbox-exec')
    assert.deepEqual(launch.args.slice(-2), ['/bin/echo', 'hi'])
  })
})

const executable = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body, { mode: 0o700 })
}

/** The Codex found on this Mac, driven as an assistant. The program that answers is a stand-in; how it is found and started is not. */
async function codexAssistant(t: TestContext, mode?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-assistant-'))), log = join(root, 'acp.log'), started = join(root, 'started')
  const previous = { HOME: process.env.HOME, MEC_STATE_DIR: process.env.MEC_STATE_DIR, PATH: process.env.PATH }
  const store = new Store(join(root, 'state.sqlite'))
  t.after(() => { store.close(); Object.assign(process.env, previous); rmSync(root, { recursive: true, force: true }) })
  for (const name of ['home', 'state', 'work']) mkdirSync(join(root, name))
  Object.assign(process.env, { HOME: join(root, 'home'), MEC_STATE_DIR: join(root, 'state'), PATH: join(root, 'bin') })
  executable(join(root, 'bin', 'codex'), "#!/bin/sh\ncase \"$1\" in --version) echo 'codex 0.180.0' ;; *) echo 'Logged in' ;; esac\n")
  executable(join(root, 'bin', 'codex-acp'), `#!/bin/sh
echo "$INITIAL_AGENT_MODE" >> "${started}"
exec "${process.execPath}" "${fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))}"
`)
  let codex: AcpAgentConfig | undefined
  await new ProgramDirectory({ isolated: true, bundled: false, reconcile(_, agents) { codex = agents.find(entry => entry.id === 'acp:codex') } }).refresh()
  assert.ok(codex, 'Codex was found')
  const registry = new RuntimeRegistry()
  registry.register(new AcpRuntimeAdapter({ ...codex, ...(mode && { mode }), env: { ...codex.env, STUB_LOG: log, STUB_MODES: 'read-only,agent' } }))
  const engine = new HarnessFacade({ store: store.harness, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
  const { run } = engine.startRun({ owner: 'owner', title: 'codex' })
  const { sessions: [session] } = await engine.spawn({
    runId: run.runId, mode: 'single', runtimeId: 'acp:codex', sandboxTier: 'seatbelt_rw', cwd: join(root, 'work'), role: 'coder',
    prompt: 'List three defects', autoStart: true, skipCanaryProbe: true, postResultToBoard: false,
  })
  const idle = async () => assert.equal(await engine.waitForSessionIdle(session!.sessionId, 8_000), true)
  await idle()
  return {
    ask: async (text: string) => { await engine.steerSession(session!.sessionId, text, 'steer'); await idle() },
    seen: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { session?: string, mode?: string }),
    startedIn: () => readFileSync(started, 'utf8').trim().split('\n'),
  }
}

it('a follow-up to a Codex assistant continues the same Codex session', { skip: noSandbox }, async t => {
  const { ask, seen } = await codexAssistant(t)
  await ask('Now fix the second one')
  assert.deepEqual(seen().flatMap(entry => entry.session ?? []), ['session/new', 'session/load'])
})

it('Codex starts read-only even where the owner allowed more, so its first start writes nothing into their settings', { skip: noSandbox }, async t => {
  const { startedIn, seen } = await codexAssistant(t, 'agent')
  assert.deepEqual([...new Set(startedIn())], ['read-only'])
  assert.deepEqual(seen().flatMap(entry => entry.mode ?? []), ['agent'])
})

it('an agent installed by the product works again after Node moved and it is installed once more', { skip: process.platform !== 'darwin' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-moved-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const files = join(root, 'programs', 'pi', 'node_modules'), command = join(root, 'programs', 'pi', 'bin', 'pi')
  for (const path of ['@earendil-works/pi-coding-agent/dist/bundle/cli.js', 'pi-acp/dist/index.js']) executable(join(files, path), '')
  await installProgram(root, 'pi', true)
  assert.equal(managedCommand(root, 'pi'), command)
  executable(command, readFileSync(command, 'utf8').replaceAll(process.execPath, join(root, 'moved', 'node')))
  assert.equal(managedCommand(root, 'pi'), undefined)
  await installProgram(root, 'pi', true)
  assert.equal(managedCommand(root, 'pi'), command)
  assert.ok(existsSync(command))
})
