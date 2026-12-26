import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { programLaunch, spawnCodexSubscription, spawnWithProtectedSettings } from '../runtime/programs/launch.ts'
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
