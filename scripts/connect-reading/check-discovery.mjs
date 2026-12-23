// Probe only a fresh, isolated PATH. No installed software or real accounts participate.
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { isolate } from './core.mjs'
import { installPrograms } from './fixture-program.mjs'

async function checkDiscovery() {
  const { root, bin, home, workspace } = await isolate()
  const { AcpRuntimeAdapter } = await import('../../core/runtime/acp-adapter.ts')
  const { acpLaunchSchema } = await import('../../core/runtime/acp-launch.ts')
  const { ProgramDirectory, programStatusSchema, programTable } = await import('../../core/runtime/programs.ts')
  const marker = join(root, 'forbidden')
  const fake = (path, code) => writeFileSync(path, '#!' + process.execPath + '\n' + code, { mode: 0o700 })
  const forbidden = path => fake(path, 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "called")')
  const outside = join(root, 'untrusted')
  mkdirSync(outside)
  for (const file of ['zsh', 'claude', 'codex', 'opencode', 'npx']) forbidden(join(outside, file))
  process.env.SHELL = join(outside, 'zsh')
  const overrides = { opencode: join(outside, 'opencode') }
  let calls = 0
  let agents = []
  const directory = new ProgramDirectory({
    isolated: true, bundled: false, overrides,
    reconcile(statuses, detected) {
      calls++
      assert.equal(statuses.length, programTable.length)
      assert(!JSON.stringify(statuses).includes(root))
      assert(!JSON.stringify(statuses).includes('private-field'))
      assert(detected.every(agent => isAbsolute(agent.command)))
      agents = detected
    },
  })
  const status = id => directory.list().find(item => item.id === id)
  const agent = id => agents.find(item => item.id === 'acp:' + id)
  const absent = async () => {
    const entries = await directory.refresh()
    // 方向第 5 节新增 Pi。原有 24 项仍须齐全，Pi 单列。
    assert.equal(entries.filter(p => p.id !== 'pi').length, 24)
    assert.equal(entries.length, 25)
    assert.equal(new Set(entries.map(p => p.id)).size, 25)
    assert.equal(entries.find(p => p.id === 'pi')?.label, 'Pi')
    assert(entries.every(s => s.state === 'not_installed' && !s.canRead && !s.action))
    assert.equal(agents.length, 0)
    assert(!existsSync(marker))
  }

  assert.deepEqual(directory.list(), [])
  process.env.PATH = ''
  await absent()
  const linked = join(home, 'link')
  symlinkSync(outside, linked)
  symlinkSync(join(outside, 'claude'), join(bin, 'claude'))
  linkSync(join(outside, 'codex'), join(bin, 'codex'))
  process.env.PATH = [outside, linked, bin, '.', ''].join(':')
  await absent()
  unlinkSync(join(bin, 'claude'))
  unlinkSync(join(bin, 'codex'))
  console.log('PASS empty or untrusted PATH, login shell, override, symlink and hard link never launch an executable')

  process.env.PATH = bin
  const fixtures = installPrograms(bin, { programs: ['claude', 'codex'] })
  const before = calls
  const refresh = directory.refresh()
  assert.equal(directory.refresh(), refresh)
  await Promise.all(Array.from({ length: 16 }, () => directory.refresh()))
  assert.equal(calls - before, 1)
  assert.equal(await refresh, directory.list())
  assert.deepEqual(directory.list().slice(0, 2).map(s => [s.id, s.state, s.version, s.canRead]),
    [['claude-code', 'ready', '2.5.0', true], ['codex', 'ready', '2.5.0', true]])
  assert.equal(agent('claude-code').command, fixtures.claudeAdapter)
  assert.equal(agent('claude-code').env.CLAUDE_CODE_EXECUTABLE, fixtures.claude)
  assert.equal(agent('codex').command, fixtures.codexAdapter)
  assert.equal(agent('codex').env.CODEX_PATH, fixtures.codex)
  assert.equal(directory.reader('claude-code').command, fixtures.claude)
  assert.equal(directory.reader('codex').command, fixtures.codex)
  assert.equal(directory.reader('constructor'), undefined)
  assert(!programStatusSchema.safeParse({ ...status('codex'), path: fixtures.codex }).success)
  assert(!programStatusSchema.safeParse({ ...status('codex'), account: 'private-field' }).success)
  console.log('PASS 18 concurrent refresh requests share one scan, 2 registered adapters target the exact discovered CLIs')

  const current = new AcpRuntimeAdapter(agent('claude-code'))
  assert((await current.probe()).available)
  const original = readFileSync(fixtures.claude)
  unlinkSync(fixtures.claude)
  symlinkSync(join(outside, 'claude'), fixtures.claude)
  assert.equal(directory.reader('claude-code'), undefined)
  assert.equal((await current.probe()).available, false)
  assert(!existsSync(marker))
  unlinkSync(fixtures.claude)
  writeFileSync(fixtures.claude, original, { mode: 0o700 })
  fixtures.setAdapter(false)
  assert.equal(status('claude-code').state, 'ready')
  assert.equal((await current.probe()).available, false)
  await directory.refresh()
  assert.equal(agents.length, 0)
  for (const [id, adapter] of [['claude-code', 'claude-agent-acp'], ['codex', 'codex-acp']]) {
    assert.equal(status(id).state, 'adapter_missing')
    assert.deepEqual(status(id).action, { kind: 'install', command: 'npm install -g @agentclientprotocol/' + adapter })
    assert(directory.reader(id) && status(id).canRead)
  }
  console.log('PASS cached launch and reading reject a swapped symlink; missing adapters preserve direct CLI reading')

  fixtures.setAdapter(true)
  fixtures.setSignedIn(false)
  await directory.refresh()
  for (const [id, command] of [['claude-code', 'claude auth login'], ['codex', 'codex login']]) {
    assert.equal(status(id).state, 'signed_out')
    assert.deepEqual(status(id).action, { kind: 'login', command })
    assert.equal(directory.reader(id), undefined)
    assert.equal(status(id).canRead, false)
  }
  assert.equal(agents.length, 0)
  fixtures.setSignedIn(true)
  installPrograms(bin, { programs: ['opencode'] })
  await directory.refresh()
  assert.equal(agents.length, 3)
  assert.equal(agent('opencode').command, join(bin, 'opencode'))
  assert.deepEqual(agent('opencode').args, ['acp'])
  assert.equal(status('opencode').canRead, false)
  console.log('PASS signed-out commands, sign-in recovery and hot discovery of a native ACP program')

  const probes = join(root, 'probe-count')
  function claude(version, statusCode = 'console.log(JSON.stringify({loggedIn:true, email:"private-field"}))') {
    fake(fixtures.claude, [
      'require("node:fs").appendFileSync(' + JSON.stringify(probes) + ', process.argv.slice(2).join(" ")+"\\n")',
      'console.error("private-field", process.cwd())',
      'if(process.argv[2]==="--version")console.log(' + JSON.stringify(version + ' (Claude Code)') + ')',
      'else if (process.argv.slice(2).join(" ")==="auth status") { ' + statusCode + ' }',
      'else process.exitCode=23',
    ].join('\n'))
  }
  claude('2.1.326')
  await Promise.all(Array.from({ length: 10 }, () => directory.refresh()))
  assert.deepEqual(readFileSync(probes, 'utf8').trim().split('\n').sort(), ['--version', 'auth status'])
  assert.equal(status('claude-code').state, 'too_old')
  assert.deepEqual(status('claude-code').action, { kind: 'upgrade', command: 'claude update' })
  assert.equal(agent('claude-code'), undefined)
  assert.equal(directory.reader('claude-code'), undefined)
  for (const version of ['2.1.327', '2.10.0', '10.0.0']) {
    claude(version)
    await directory.refresh()
    assert.equal(status('claude-code').state, 'ready')
    assert.equal(status('claude-code').version, version)
  }
  claude('2.1.327', 'console.log("private-field")')
  await directory.refresh()
  assert.equal(status('claude-code').state, 'unknown')
  assert(agent('claude-code'))
  assert.equal(directory.reader('claude-code'), undefined)
  console.log('PASS exactly one version and login call per scan, numerical version boundary, no account or path in public state')

  claude('2.1.327', 'setInterval(()=>{}, 60000)')
  const start = Date.now()
  await directory.refresh()
  assert(Date.now() - start >= 4900 && Date.now() - start < 10000)
  assert.equal(status('claude-code').state, 'unknown')
  assert(agent('claude-code'))
  assert.equal(directory.reader('claude-code'), undefined)
  claude('2.1.327')
  await directory.refresh()
  assert.equal(status('claude-code').state, 'ready')
  console.log('PASS a stuck status process times out after five seconds; unknown does not block ACP; refresh recovers')

  const aliasDir = join(home, 'tools')
  mkdirSync(aliasDir)
  fake(join(aliasDir, 'kimi-code'), 'console.log("3.0.0")')
  fake(join(bin, 'kimi'), 'console.log("2.0.0")')
  process.env.PATH = aliasDir + ':' + bin
  await directory.refresh()
  assert.equal(agent('kimi').command, join(aliasDir, 'kimi-code'))
  assert.equal(status('kimi').version, '3.0.0')
  assert(!existsSync(marker))
  console.log('PASS earlier PATH directories win even when the earlier match is an alias')

  const customPath = join(aliasDir, 'custom')
  fake(customPath, 'process.exitCode = 1')
  const custom = acpLaunchSchema.parse({ name: 'custom', command: 'custom', args: ['--agent'], env: { PATH: aliasDir } })
  assert.deepEqual(acpLaunchSchema.parse(custom), custom)
  for (const bad of ['npm', '/usr/local/bin/npx', 'pnpm', 'bunx', 'corepack', '/bin/npm-cli.js']) {
    assert(!acpLaunchSchema.safeParse({ ...custom, command: bad }).success)
  }
  const input = {
    sessionId: 'check', runId: 'fixture', cwd: workspace, prompt: 'Check',
    sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', baseEnv: { HOME: home, PATH: '' },
  }
  for (const command of ['custom', customPath, relative(workspace, customPath)]) {
    let attempted
    const runtime = new AcpRuntimeAdapter({
      ...custom, command,
      spawnFn(resolved, args, opts) {
        attempted = { resolved, args, path: opts.env.PATH }
        throw new Error('private-field ' + resolved)
      },
    })
    const result = await runtime.probe({ env: input.baseEnv })
    assert(result.available && !JSON.stringify(result).includes(root))
    await assert.rejects(runtime.start(input), error => !String(error).includes(root) && !String(error).includes('private-field'))
    assert.deepEqual(attempted, { resolved: customPath, args: ['--agent'], path: aliasDir })
  }
  const missing = new AcpRuntimeAdapter({ command: join(home, 'missing') })
  assert(!JSON.stringify(await missing.probe()).includes(root))
  await assert.rejects(missing.start(input), error => error.code === 'missing_dependency' && !String(error).includes(root))
  assert(!existsSync(marker))
  console.log('PASS custom name, absolute and relative command resolve before spawn; package runners rejected; probe and errors redact paths')
}

if (import.meta.main) await checkDiscovery()
