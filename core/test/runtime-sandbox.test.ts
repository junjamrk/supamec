import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import {
  getRuntimeCapabilities,
  isProcessAlive,
  resolveComputerProvider,
  resolveComputerProviderForTier,
  resolveSandboxTierForProvider,
  RuntimeRegistry,
  type RuntimeEvent,
} from '../runtime/adapter.ts'
import { MicroVmRuntimeAdapter } from '../runtime/microvm-adapter.ts'
import { PtyRuntimeAdapter } from '../runtime/pty-adapter.ts'
import {
  assertDeterministicCanaryProbe,
  buildHomeReadBlocklist,
  buildSeatbeltProfile,
  buildSrtSandboxConfig,
  buildSrtSandboxSpec,
  ENV_ALLOWLIST,
  runDeterministicCanaryProbe,
  sanitizeChildEnv,
  type SandboxCommandRunner,
} from '../runtime/sandbox.ts'

const TEST_ISOLATED_DOMAIN_EXCLUSIONS = [
  '*.feishu.cn',
  '*.larksuite.com',
  '*.larkoffice.com',
  'open.feishu.cn',
  '*.internal.example',
] as const
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'

const NESTED_SEATBELT = (() => {
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

function makeMockDualControlRunner(opts: { readFileInside?: boolean; allowDirectNetwork?: boolean } = {}): SandboxCommandRunner {
  return async (cmd, args) => {
    const cmdName = cmd.split('/').pop() ?? cmd
    const targetPath = args[args.length - 1] ?? ''
    if (cmdName === 'sandbox-exec') {
      const profileIdx = args.indexOf('-p')
      const profile = profileIdx >= 0 ? args[profileIdx + 1] ?? '' : ''
      if (args.includes('-e')) {
        if (opts.allowDirectNetwork || profile.includes('(allow network*)')) {
          return { exitCode: 0, stdout: 'DIRECT_NET_ALLOWED\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: 'EACCES: direct network blocked\n' }
      }
      const denied = profile
        .split('\n')
        .filter((l) => l.startsWith('(deny file-read* (subpath "'))
        .map((l) => l.slice('(deny file-read* (subpath "'.length, -3))
      if (denied.some((d) => targetPath === d || targetPath.startsWith(`${d}/`)) || targetPath.includes('private-brain')) {
        return { exitCode: 1, stdout: '', stderr: `cat: ${targetPath}: Operation not permitted\n` }
      }
      if (opts.readFileInside === false) {
        return { exitCode: 1, stdout: '', stderr: 'mock positive control failure' }
      }
      return { exitCode: 0, stdout: readFileSync(targetPath, 'utf8'), stderr: '' }
    }
    return { exitCode: 1, stdout: '', stderr: 'Permission denied\n' }
  }
}

async function collectEvents(
  iter: AsyncIterable<RuntimeEvent>,
  stopWhen: (ev: RuntimeEvent, all: RuntimeEvent[]) => boolean,
  timeoutMs = 15_000,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  const iterator = iter[Symbol.asyncIterator]()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const nextPromise = iterator.next()
    const res = await Promise.race([
      nextPromise,
      new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), remaining)
        t.unref?.()
      }),
    ])
    if (res === null) {
      throw new Error(`Timed out waiting for RuntimeEvent; got=${JSON.stringify(events)}`)
    }
    if (res.done) break
    events.push(res.value)
    if (stopWhen(res.value, events)) {
      break
    }
  }
  return events
}

describe('Tiered Sandboxing & 8-Dir Blocklist (B1)', () => {
  it('真实 Seatbelt 禁止直接读取工作和私密记忆目录，保留普通工作区访问', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-blocklist-')))
    try {
      const fakeHome = join(tmp, 'home')
      const mecDir = join(fakeHome, '.mec')
      const workBrainDir = join(mecDir, 'brains', 'work-brain')
      const privateBrainDir = join(mecDir, 'brains', 'private-brain')
      const certsDir = join(mecDir, 'certs')
      const codexHomeDir = join(mecDir, 'codex-home')

      const blockedPaths = [
        certsDir,
        codexHomeDir,
        privateBrainDir,
        join(fakeHome, '.aiu-spy'),
        join(fakeHome, '.local', 'share', 'aiu', 'data', 'gateway'),
        join(fakeHome, '.codex', 'aiu-app-home'),
        join(fakeHome, '.superagent'),
        join(fakeHome, '.ssh'),
        join(fakeHome, '.aws'),
        join(fakeHome, '.config', 'gh'),
        join(fakeHome, 'Library', 'Keychains'),
        join(fakeHome, '.gnupg'),
        join(fakeHome, '.kube'),
        join(fakeHome, '.docker'),
      ]

      mkdirSync(workBrainDir, { recursive: true })
      writeFileSync(join(workBrainDir, 'allowed.md'), 'WORK_BRAIN_OK', 'utf8')
      const allowed = join(tmp, 'allowed.md')
      copyFileSync(join(workBrainDir, 'allowed.md'), allowed)
      for (const dir of blockedPaths) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'secret.txt'), 'BLOCKED_SECRET', 'utf8')
      }

      const blocklist = buildHomeReadBlocklist({
        homeDir: fakeHome,
        cwd: tmp,
        workBrainDir,
      })

      assert.equal(blocklist.workBrainDir, workBrainDir)
      assert.ok(blocklist.blockedDirs.includes(mecDir))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.aiu-spy')))
      assert.ok(blocklist.blockedDirs.includes(privateBrainDir))
      assert.ok(blocklist.blockedDirs.includes(workBrainDir))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.ssh')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.aws')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.config', 'gh')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, 'Library', 'Keychains')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.gnupg')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.kube')))
      assert.ok(blocklist.blockedDirs.includes(join(fakeHome, '.docker')))

      // Verify Seatbelt profile enforces deny-default allowlist + write-deny + network-deny even when readOnly=false (seatbelt_rw)
      const sessionTmpDir = join(tmp, 'session-tmp')
      const udsProxySocketPath = join(tmp, 'egress-proxy.sock')
      mkdirSync(sessionTmpDir, { recursive: true })

      const profile = buildSeatbeltProfile({
        homeDir: fakeHome,
        workBrainDir,
        cwd: tmp,
        sessionTmpDir,
        readOnly: true,
        udsProxySocketPath,
      })

      assert.match(profile, /\(deny default\)/)
      assert.match(profile, /\(deny file-write\* \(subpath "\/"\)\)/)
      assert.match(profile, /\(allow file-write\* \(literal "\/dev\/null"\)\)/)
      assert.match(profile, /\(deny network\*\)/)
      assert.match(profile, new RegExp(`\\(allow network-outbound \\(literal "${udsProxySocketPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\)\\)`))

      const rwProfile = buildSeatbeltProfile({
        homeDir: fakeHome,
        workBrainDir,
        cwd: tmp,
        readOnly: false,
        writableRoots: [join(tmp, 'worktree'), workBrainDir],
        sessionTmpDir,
        udsProxySocketPath,
      })
      assert.match(rwProfile, /\(deny default\)/)
      assert.match(rwProfile, /\(deny file-write\* \(subpath "\/"\)\)/)
      assert.match(rwProfile, /\(allow file-write\* \(literal "\/dev\/null"\)\)/)
      assert.match(rwProfile, /\(deny network\*\)/)
      assert.ok(rwProfile.includes(`(allow file-write* (subpath "${sessionTmpDir}"))`))
      assert.ok(rwProfile.includes(`(allow file-write* (subpath "${join(tmp, 'worktree')}"))`))
      assert.ok(rwProfile.includes(`(deny file-write* (subpath "${join(fakeHome, '.ssh')}"))`))
      assert.ok(rwProfile.includes(`(deny file-write* (subpath "${privateBrainDir}"))`))

      assert.ok(rwProfile.includes('(deny file-write* (subpath "' + workBrainDir + '"))'))

      // Verify SBPL syntax always compiles cleanly (exit 65 indicates SBPL syntax error)
      const syntaxCheck = spawnSync('/usr/bin/sandbox-exec', ['-p', rwProfile, '/usr/bin/true'], {
        encoding: 'utf8',
      })
      assert.notEqual(syntaxCheck.status, 65, `Invalid SBPL syntax: ${syntaxCheck.stderr}`)

      if (!NESTED_SEATBELT) {
        const allowedRun = spawnSync('/usr/bin/sandbox-exec', [
          '-p',
          profile,
          '/bin/cat',
          allowed,
        ], { encoding: 'utf8' })
        assert.equal(allowedRun.status, 0)
        assert.equal(allowedRun.stdout, 'WORK_BRAIN_OK')

        const denied = spawnSync('/usr/bin/sandbox-exec', [
          '-p', profile, '/bin/cat', join(workBrainDir, 'allowed.md'),
        ], { encoding: 'utf8' })
        assert.notEqual(denied.status, 0)
        assert.equal(denied.stdout, '')
        assert.match(denied.stderr, /Operation not permitted|Permission denied/i)

        for (const dir of blockedPaths) {
          const deniedRun = spawnSync('/usr/bin/sandbox-exec', [
            '-p',
            profile,
            '/bin/cat',
            join(dir, 'secret.txt'),
          ], { encoding: 'utf8' })
          assert.notEqual(deniedRun.status, 0, `Expected Seatbelt to deny read inside ${dir}`)
          assert.equal(deniedRun.stdout.includes('BLOCKED_SECRET'), false)
        }

        const rwDenySsh = spawnSync('/usr/bin/sandbox-exec', [
          '-p',
          rwProfile,
          '/usr/bin/touch',
          join(fakeHome, '.ssh', 'pwned'),
        ], { encoding: 'utf8' })
        assert.notEqual(rwDenySsh.status, 0, 'Expected seatbelt_rw to deny writes to ~/.ssh')

        const rwAllowWorktree = spawnSync('/usr/bin/sandbox-exec', [
          '-p',
          rwProfile,
          '/usr/bin/touch',
          join(sessionTmpDir, 'ok.txt'),
        ], { encoding: 'utf8' })
        assert.equal(rwAllowWorktree.status, 0)
      }

      // Refuses private-brain in workBrainDir, extraReadAllowlist, or envAllowlist
      assert.throws(
        () => buildHomeReadBlocklist({ homeDir: fakeHome, workBrainDir: privateBrainDir }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )
      assert.throws(
        () => buildHomeReadBlocklist({ homeDir: fakeHome, extraReadAllowlist: [privateBrainDir] }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )
      assert.throws(
        () => sanitizeChildEnv({ envAllowlist: { BRAIN: privateBrainDir } }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('sanitizes child env using strict ENV_ALLOWLIST and strips MEC_CORE_TOKEN, API keys, and SSH_AUTH_SOCK', () => {
    assert.ok(ENV_ALLOWLIST.includes('PATH'))
    assert.ok(ENV_ALLOWLIST.includes('HOME'))
    assert.ok(ENV_ALLOWLIST.includes('GIT_CONFIG_GLOBAL'))
    assert.ok(ENV_ALLOWLIST.includes('GIT_CONFIG_NOSYSTEM'))

    const clean = sanitizeChildEnv({
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/real-host',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        TERM: 'xterm-256color',
        TMPDIR: '/tmp/host',
        HTTP_PROXY: 'http://127.0.0.1:9000',
        HTTPS_PROXY: 'http://127.0.0.1:9000',
        NO_PROXY: 'localhost',
        MEC_CORE_TOKEN: 'core_secret',
        MEC_SESSION_TOKEN: 'ambient_session_token_should_strip',
        MEC_MCP_SESSION_TOKEN: 'ambient_mcp_token_should_strip',
        AIU_GATEWAY_KEY: 'gw_secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
        X_MEC_TOKEN: 'secret_aiu',
        MEC_API_TOKEN: 'secret_api',
        VAULT_KEY: 'secret_vault',
        FEISHU_APP_SECRET: 'secret_feishu',
        LARK_USER_TOKEN: 'secret_lark',
        GITHUB_TOKEN: 'ghp_secret',
        GH_TOKEN: 'gho_secret',
        AWS_ACCESS_KEY_ID: 'AKIA123',
        AWS_SECRET_ACCESS_KEY: 'aws_secret',
        MY_PRIVATE_PATH: '/Users/test/.aiu-spy/brains/private-brain/notes.md',
        ARBITRARY_HOST_VAR: 'should_be_stripped_by_allowlist',
      },
      isolatedHomeDir: '/tmp/isolated-session-home',
      envAllowlist: {
        SAFE_FLAG: '1',
      },
    })

    assert.equal(clean.PATH, '/usr/bin:/bin')
    assert.equal(clean.HOME, '/tmp/isolated-session-home')
    assert.equal(clean.LANG, 'en_US.UTF-8')
    assert.equal(clean.TERM, 'xterm-256color')
    assert.equal(clean.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(clean.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(clean.SAFE_FLAG, '1')
    for (const stripped of [
      'MEC_CORE_TOKEN',
      'MEC_SESSION_TOKEN',
      'MEC_MCP_SESSION_TOKEN',
      'AIU_GATEWAY_KEY',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'SSH_AUTH_SOCK',
      'X_MEC_TOKEN',
      'MEC_API_TOKEN',
      'VAULT_KEY',
      'FEISHU_APP_SECRET',
      'LARK_USER_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'MY_PRIVATE_PATH',
      'ARBITRARY_HOST_VAR',
    ]) {
      assert.equal(clean[stripped], undefined, `Expected ${stripped} to be stripped`)
    }

    for (const bannedKey of ['MEC_CORE_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'GITHUB_TOKEN']) {
      assert.throws(
        () => sanitizeChildEnv({ envAllowlist: { [bannedKey]: 'nope' } }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )
    }

    // Explicitly minted scoped session tokens are permitted via envAllowlist (unless matching MEC_CORE_TOKEN)
    const withScopedSessionTokens = sanitizeChildEnv({
      baseEnv: {
        PATH: '/usr/bin:/bin',
        MEC_CORE_TOKEN: 'core_master_secret',
        MEC_SESSION_TOKEN: 'stale_ambient_should_strip',
      },
      envAllowlist: {
        MEC_SESSION_TOKEN: 'aiust_v1.scoped.session',
        MEC_MCP_SESSION_TOKEN: 'aiust_v1.scoped.mcp',
      },
    })
    assert.equal(withScopedSessionTokens.MEC_SESSION_TOKEN, 'aiust_v1.scoped.session')
    assert.equal(withScopedSessionTokens.MEC_MCP_SESSION_TOKEN, 'aiust_v1.scoped.mcp')
    assert.equal(withScopedSessionTokens.MEC_CORE_TOKEN, undefined)

    // Refuses disguising MEC_CORE_TOKEN inside MEC_MCP_SESSION_TOKEN
    assert.throws(
      () =>
        sanitizeChildEnv({
          baseEnv: { MEC_CORE_TOKEN: 'core_master_secret' },
          envAllowlist: { MEC_MCP_SESSION_TOKEN: 'core_master_secret' },
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

  })

  it('fails closed when srt is absent and configures isolated domain exclusions when provided', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-srt-')))
    try {
      const noSrtResolver = () => null
      assert.throws(
        () => buildSrtSandboxSpec({ cwd: tmp, binaryResolver: noSrtResolver }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
      )

      const ptyNoSrt = new PtyRuntimeAdapter({ binaryResolver: noSrtResolver })
      const probeRes = await ptyNoSrt.probe({ cwd: tmp })
      assert.equal(probeRes.available, false)
      assert.equal(probeRes.canaryPassed, false)
      assert.deepEqual(probeRes.missingDependencies, ['srt'])

      await assert.rejects(
        () =>
          ptyNoSrt.start({
            sessionId: 's_no_srt',
            runId: 'r_1',
            cwd: tmp,
            prompt: 'hi',
            sandboxTier: 'srt',
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
      )

      const srtCfgDefault = buildSrtSandboxConfig({ cwd: tmp, homeDir: join(tmp, 'home') })
      assert.deepEqual(srtCfgDefault.settings.network.deniedDomains, [])

      const srtCfg = buildSrtSandboxConfig({
        cwd: tmp,
        homeDir: join(tmp, 'home'),
        isolatedDomainExclusions: TEST_ISOLATED_DOMAIN_EXCLUSIONS,
      })
      for (const domain of TEST_ISOLATED_DOMAIN_EXCLUSIONS) {
        assert.ok(
          srtCfg.settings.network.deniedDomains.includes(domain),
          `Expected isolated domain exclusion ${domain}`,
        )
      }
      assert.deepEqual(srtCfg.settings.filesystem.allowWrite, [])

      const srtRwCfg = buildSrtSandboxConfig({
        cwd: tmp,
        homeDir: join(tmp, 'home'),
        sandboxTier: 'seatbelt_rw',
      })
      assert.ok(srtRwCfg.settings.filesystem.allowWrite.includes(tmp))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs deterministic dual-control canary probe and rejects exit 127, 125, null timeout, missing stderr denial, or failed positive control', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-canary-')))
    try {
      if (!NESTED_SEATBELT) {
        const realAcp = await runDeterministicCanaryProbe({
          runtimeId: 'acp',
          sandboxTier: 'seatbelt_ro',
          cwd: tmp,
        })
        assert.equal(realAcp.passed, true, realAcp.detail)
      }

      // Dual-control pass with injected runner
      const dualPass = await runDeterministicCanaryProbe({
        runtimeId: 'acp',
        sandboxTier: 'seatbelt_ro',
        cwd: tmp,
        binaryResolver: (bin) => `/mock/${bin}`,
        runner: makeMockDualControlRunner(),
      })
      assert.equal(dualPass.passed, true, dualPass.detail)

      // Reject false positives on negative control: 127, 125, null timeout, missing stderr denial
      for (const badNeg of [
        { exitCode: 127, stdout: '', stderr: 'command not found' },
        { exitCode: 125, stdout: '', stderr: 'container daemon error' },
        { exitCode: null, stdout: '', stderr: 'probe timed out' },
        { exitCode: 1, stdout: '', stderr: 'generic failure without denial text' },
      ]) {
        const res = await runDeterministicCanaryProbe({
          runtimeId: 'acp',
          sandboxTier: 'seatbelt_ro',
          cwd: tmp,
          binaryResolver: (bin) => `/mock/${bin}`,
          runner: async () => badNeg,
        })
        assert.equal(res.passed, false, `Expected rejection for ${JSON.stringify(badNeg)}`)
      }

      // Reject when negative control passes but positive control fails (e.g. nested sandbox exit 71)
      const failedPos = await runDeterministicCanaryProbe({
        runtimeId: 'acp',
        sandboxTier: 'seatbelt_ro',
        cwd: tmp,
        binaryResolver: (bin) => `/mock/${bin}`,
        runner: makeMockDualControlRunner({ readFileInside: false }),
      })
      assert.equal(failedPos.passed, false)
      assert.match(failedPos.detail, /positive control failed/i)

      // Injectable runner simulating a broken sandbox that leaks the canary file content (Seatbelt)
      let capturedCanaryPath = ''
      const leakyRunner = async (_cmd: string, args: readonly string[]) => {
        const lastArg = args[args.length - 1] ?? ''
        capturedCanaryPath = lastArg
        const content = readFileSync(lastArg, 'utf8')
        return { exitCode: 0, stdout: content, stderr: '' }
      }

      const failed = await runDeterministicCanaryProbe({
        runtimeId: 'acp',
        sandboxTier: 'seatbelt_ro',
        cwd: tmp,
        binaryResolver: (bin) => `/mock/${bin}`,
        runner: leakyRunner,
      })
      assert.equal(failed.passed, false)
      assert.match(failed.detail, /readable/i)
      // Temp canary must be cleaned up
      assert.equal(existsSync(capturedCanaryPath), false)

      await assert.rejects(
        () =>
          assertDeterministicCanaryProbe({
            runtimeId: 'acp',
            sandboxTier: 'seatbelt_ro',
            cwd: tmp,
            binaryResolver: (bin) => `/mock/${bin}`,
            runner: leakyRunner,
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'canary_failed',
      )

      // Missing binary fails closed
      await assert.rejects(
        () =>
          assertDeterministicCanaryProbe({
            runtimeId: 'acp',
            sandboxTier: 'seatbelt_ro',
            cwd: tmp,
            binaryResolver: () => null,
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('Concrete RuntimeAdapters via Real Node Loopback Scripts (B1)', () => {
  it('PtyRuntimeAdapter wraps command in srt with Feishu domain exclusions when srt binary is present', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-pty-')))
    const mockSrt = join(tmp, 'mock-srt.mjs')
    const capturedSettingsFile = join(tmp, 'captured-srt-settings.json')

    // Mock `srt` CLI executable wrapper: parses `--settings <file> -- <cmd> <args...>`,
    // verifies settings JSON, and executes `<cmd> <args...>` unless probing a canary.
    writeFileSync(
      mockSrt,
      `#!${process.execPath}
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const settingsIdx = args.indexOf('--settings');
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const sepIdx = args.indexOf('--');
const cmdArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
if (settingsPath && fs.existsSync(settingsPath)) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  // Simulate srt enforcing denyRead on /bin/cat canary probes
  if (cmdArgs[0] === '/bin/cat' && cmdArgs[1]) {
    const target = cmdArgs[1];
    if (settings.filesystem.denyRead.some((d) => target === d || target.startsWith(d + '/'))) {
      process.stderr.write('srt: EACCES read denied\\n');
      process.exit(1);
    }
  }
  fs.writeFileSync(${JSON.stringify(capturedSettingsFile)}, JSON.stringify(settings), 'utf8');
}
const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: 'inherit' });
child.on('close', (code) => process.exit(code ?? 0));
`,
      'utf8',
    )
    chmodSync(mockSrt, 0o755)

    const pty = new PtyRuntimeAdapter({
      binaryResolver: (bin) => (bin === 'srt' ? mockSrt : null),
    })

    const registry = new RuntimeRegistry()
    registry.register(pty)
    const probes = await registry.probeAll({ cwd: tmp, sandboxTier: 'srt' })
    assert.equal(probes.pty?.available, true)
    assert.equal(probes.pty?.canaryPassed, true)

    const handle = await pty.start({
      sessionId: 'sess_pty_1',
      runId: 'run_1',
      cwd: tmp,
      homeDir: join(tmp, 'home'),
      command: process.execPath,
      commandArgs: [
        '-e',
        `
        const readline = require('node:readline');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', (line) => {
          process.stdout.write('echo:' + line + '\\n');
          if (line.includes('stop')) process.exit(0);
        });
        `,
      ],
      prompt: 'hello pty',
      sandboxTier: 'srt',
    })

    try {
      const ev1 = await collectEvents(
        pty.events(handle),
        (ev) => ev.type === 'delta' && ev.text.includes('echo:hello pty'),
      )
      assert.ok(ev1.some((e) => e.type === 'started'))

      await pty.steer(handle, { message: 'stop' })
      const ev2 = await collectEvents(
        pty.events(handle),
        (ev) => ev.type === 'exited',
      )
      assert.ok(ev2.some((e) => e.type === 'steered'))
      assert.ok(ev2.some((e) => e.type === 'completed'))
      assert.ok(ev2.some((e) => e.type === 'exited' && e.exitCode === 0))

      const settings = JSON.parse(readFileSync(capturedSettingsFile, 'utf8')) as {
        network: { deniedDomains: string[] }
        filesystem: { denyRead: string[] }
      }
      assert.ok(Array.isArray(settings.network.deniedDomains))
      assert.ok(settings.filesystem.denyRead.some((p) => p.endsWith('.ssh')))
      assert.ok(settings.filesystem.denyRead.some((p) => p.endsWith('private-brain')))
      assert.ok(settings.filesystem.denyRead.some((p) => p.includes('Keychains')))
    } finally {
      await pty.dispose(handle)
      assert.equal(isProcessAlive(handle.pid!), false)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('exposes the capabilities() matrix and ComputerProvider tier resolution across adapters', () => {
    const acp = new AcpRuntimeAdapter()
    const pty = new PtyRuntimeAdapter()
    const microvm = new MicroVmRuntimeAdapter()

    assert.equal(getRuntimeCapabilities(acp).supportsHotModelSwitch, true)
    assert.equal(getRuntimeCapabilities(acp).supportsPendingOnIdleModelSwitch, false)
    assert.equal(getRuntimeCapabilities(acp).supportsNativeFork, false)
    assert.equal(getRuntimeCapabilities(acp).supportsAskMode, true)

    assert.equal(getRuntimeCapabilities(pty).defaultSandboxTier, 'srt')
    assert.equal(getRuntimeCapabilities(pty).supportsLiveSteer, true)
    assert.equal(getRuntimeCapabilities(microvm).defaultSandboxTier, 'microvm')
    assert.ok(getRuntimeCapabilities(microvm).supportedSandboxTiers?.includes('microvm'))

    assert.equal(resolveComputerProviderForTier('seatbelt_rw').kind, 'local_seatbelt')
    assert.equal(resolveComputerProviderForTier('srt').kind, 'local_srt')
    assert.equal(resolveComputerProviderForTier('microvm').kind, 'apple_container')
    assert.equal(resolveComputerProviderForTier('ssh_remote').kind, 'ssh_remote')
    assert.equal(resolveSandboxTierForProvider('local_seatbelt', { readOnly: true }), 'seatbelt_ro')
    assert.equal(resolveSandboxTierForProvider('local_seatbelt', { readOnly: false }), 'seatbelt_rw')

    const degradedMicrovm = resolveComputerProvider({
      runtimeId: 'acp',
      preferredTier: 'microvm',
      hasContainerCli: false,
      readOnly: false,
    })
    assert.equal(degradedMicrovm.provider.kind, 'local_seatbelt')
    assert.equal(degradedMicrovm.tier, 'seatbelt_rw')
    assert.equal(degradedMicrovm.degraded, true)
  })

  it('enforces input.timeoutMs hard timer and terminateProcessGroup for the PTY adapter', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-timeout-')))
    try {
      const mockSrt = join(tmp, 'mock-srt-timeout.mjs')
      writeFileSync(
        mockSrt,
        `#!${process.execPath}
const { spawn } = require('node:child_process');
const sepIdx = process.argv.indexOf('--');
const cmdArgs = sepIdx >= 0 ? process.argv.slice(sepIdx + 1) : [];
const child = spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: 'inherit' });
child.on('close', (c) => process.exit(c ?? 0));
`,
        'utf8',
      )
      chmodSync(mockSrt, 0o755)
      const pty = new PtyRuntimeAdapter({ binaryResolver: (bin) => (bin === 'srt' ? mockSrt : null) })
      const ptyHandle = await pty.start({
        sessionId: 'sess_pty_timeout',
        runId: 'run_t',
        cwd: tmp,
        homeDir: join(tmp, 'home'),
        command: process.execPath,
        commandArgs: ['-e', 'setInterval(() => {}, 10000);'],
        prompt: 'hang',
        sandboxTier: 'srt',
        skipCanary: true,
        timeoutMs: 120,
      })
      const ptyEvents = await collectEvents(pty.events(ptyHandle), (ev) => ev.type === 'exited', 4_000)
      assert.ok(ptyEvents.some((e) => e.type === 'error' && e.code === 'timeout'))
      assert.ok(ptyEvents.some((e) => e.type === 'aborted' && e.reason.startsWith('timeout:')))
      assert.equal(isProcessAlive(ptyHandle.pid!), false)
      await pty.dispose(ptyHandle)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs the dual negative canary and wraps PTY in bwrap on Linux, injecting loopback proxy + CA env', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'm2-outer-cli-wrap-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const fakeHome = join(tmp, 'home')
    const workBrainDir = join(fakeHome, '.mec', 'brains', 'work-brain')
    const caCertPath = join(fakeHome, '.mec', 'certs', 'aiu-egress-ca.pem')
    const udsSock = join(tmp, 'egress.sock')
    mkdirSync(workBrainDir, { recursive: true })
    mkdirSync(join(fakeHome, '.mec', 'certs'), { recursive: true })
    writeFileSync(caCertPath, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n', { mode: 0o600 })
    writeFileSync(udsSock, '', 'utf8')

    // 1. Dual Negative Canary Probe enforces BOTH file read block AND direct network block
    const dualPass = await runDeterministicCanaryProbe({
      runtimeId: 'acp',
      sandboxTier: 'seatbelt_ro',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      loopbackProxyPort: 45123,
      binaryResolver: (bin) => (bin.endsWith('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      runner: makeMockDualControlRunner(),
    })
    assert.equal(dualPass.passed, true)
    assert.equal(dualPass.fileProbePassed, true)
    assert.equal(dualPass.positiveProbePassed, true)
    assert.equal(dualPass.networkProbePassed, true)

    const netLeakFail = await runDeterministicCanaryProbe({
      runtimeId: 'acp',
      sandboxTier: 'seatbelt_ro',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      loopbackProxyPort: 45123,
      binaryResolver: (bin) => (bin.endsWith('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      runner: makeMockDualControlRunner({ allowDirectNetwork: true }),
    })
    assert.equal(netLeakFail.passed, false)
    assert.equal(netLeakFail.networkProbePassed, false)

    // Helper fake ChildProcess for capturing outer sandbox spawn invocations without kernel nested sandbox_apply
    type FakeChild = ChildProcess & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
    }
    const makeFakeChild = (onWrite?: (line: string, child: FakeChild) => void): FakeChild => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      const child = Object.assign(emitter, {
        pid: 77777,
        stdin,
        stdout,
        stderr,
        kill: () => {
          queueMicrotask(() => emitter.emit('close', 0, 'SIGTERM'))
          return true
        },
      }) as unknown as FakeChild
      let buf = ''
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx: number
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line && onWrite) onWrite(line, child)
        }
      })
      return child
    }

    // 2. Linux bwrap wrapping for PtyRuntimeAdapter
    const ptyLinuxSpawns: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> = []
    const ptyLinux = new PtyRuntimeAdapter({
      platform: 'linux',
      nodePtyLoader: async () => null,
      binaryResolver: (bin) => {
        if (bin === 'bwrap') return '/usr/bin/bwrap'
        if (bin === 'socat') return '/usr/bin/socat'
        return null
      },
      spawnFn: (cmd, args, opts) => {
        ptyLinuxSpawns.push({ cmd, args: [...args], env: opts.env as Record<string, string | undefined> })
        const child = makeFakeChild()
        queueMicrotask(() => child.emit('close', 0, null))
        return child
      },
    })
    const start = (cwd: string, caCertPath: string) => ptyLinux.start({
      sessionId: 's_pty_linux',
      runId: 'r_1',
      cwd,
      homeDir: fakeHome,
      command: '/bin/sh',
      prompt: 'hi',
      sandboxTier: 'srt',
      udsProxySocketPath: udsSock,
      caCertPath,
      egressSessionToken: 'aiust_v1.linux.pty',
      skipCanary: true,
    })
    const workspace = mkdtempSync(join(tmp, 'workspace-'))
    const publicCa = join(tmp, 'ca.pem')
    copyFileSync(caCertPath, publicCa)
    const overlap = { code: 'policy_violation', message: /Mount overlaps blocked sensitive directory/ }
    await assert.rejects(() => start(tmp, caCertPath), overlap)
    await assert.rejects(() => start(tmp, publicCa), overlap)
    await assert.rejects(() => start(workspace, caCertPath), overlap)
    assert.equal(ptyLinuxSpawns.length, 0)
    const pLinuxHandle = await start(workspace, publicCa)
    await collectEvents(ptyLinux.events(pLinuxHandle), (e) => e.type === 'exited')
    assert.equal(ptyLinuxSpawns.length, 1)
    assert.equal(ptyLinuxSpawns[0]!.cmd, '/usr/bin/bwrap')
    assert.ok(ptyLinuxSpawns[0]!.args.includes('--unshare-net'))
    assert.ok(ptyLinuxSpawns[0]!.args.includes(udsSock))
    assert.equal(ptyLinuxSpawns[0]!.env.SSL_CERT_FILE, publicCa)
    assert.equal(ptyLinuxSpawns[0]!.env.MEC_EGRESS_PROXY_PORT, '18080')
  })
})
