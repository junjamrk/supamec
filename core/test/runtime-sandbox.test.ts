import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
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
import { ClaudeRuntimeAdapter } from '../runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from '../runtime/codex-adapter.ts'
import { MicroVmRuntimeAdapter } from '../runtime/microvm-adapter.ts'
import { PtyRuntimeAdapter } from '../runtime/pty-adapter.ts'
import {
  assertDeterministicCanaryProbe,
  buildClaudeSandboxSpec,
  buildCodexSandboxSpec,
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
import { CODEX_DISABLE_SHADOW_MEMORY_FLAGS } from '../runtime/shadow-memory.ts'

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
    if (cmdName === 'claude' || (args.includes('--settings') && args.includes('--version'))) {
      return { exitCode: 0, stdout: '2.0.0-mock\n', stderr: '' }
    }
    if (cmdName === 'codex' || args[0] === 'sandbox') {
      if (targetPath.includes('.ssh') || targetPath.includes('private-brain') || targetPath.includes('canary-deny') || targetPath.includes('write-canary')) {
        return { exitCode: 1, stdout: '', stderr: 'Operation not permitted\n' }
      }
      if (opts.readFileInside === false) {
        return { exitCode: 1, stdout: '', stderr: 'mock positive control failure' }
      }
      if (existsSync(targetPath)) {
        return { exitCode: 0, stdout: readFileSync(targetPath, 'utf8'), stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'Operation not permitted\n' }
    }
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
  it('enforces 8-directory $HOME blocklist with work-brain exception and blocks private-brain via real Seatbelt', () => {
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
          join(workBrainDir, 'allowed.md'),
        ], { encoding: 'utf8' })
        assert.equal(allowedRun.status, 0)
        assert.equal(allowedRun.stdout, 'WORK_BRAIN_OK')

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

    // Verify Codex and Claude sandbox specs preserve explicit scoped session tokens while stripping ambient ones
    const tokTmp = mkdtempSync(join(tmpdir(), 'b1-scoped-tok-'))
    try {
      const codexTokenSpec = buildCodexSandboxSpec({
        cwd: tokTmp,
        homeDir: tokTmp,
        codexHomeDir: join(tokTmp, 'codex-home'),
        sandboxTier: 'seatbelt_ro',
        baseEnv: {
          PATH: '/usr/bin:/bin',
          MEC_CORE_TOKEN: 'core_master_secret',
          MEC_MCP_SESSION_TOKEN: 'ambient_should_strip',
        },
        envAllowlist: {
          MEC_SESSION_TOKEN: 'aiust_v1.codex.sess',
          MEC_MCP_SESSION_TOKEN: 'aiust_v1.codex.mcp',
        },
      })
      assert.equal(codexTokenSpec.env.MEC_SESSION_TOKEN, 'aiust_v1.codex.sess')
      assert.equal(codexTokenSpec.env.MEC_MCP_SESSION_TOKEN, 'aiust_v1.codex.mcp')
      assert.equal(codexTokenSpec.env.MEC_CORE_TOKEN, undefined)

      const claudeTokenSpec = buildClaudeSandboxSpec({
        cwd: tokTmp,
        homeDir: tokTmp,
        sandboxTier: 'seatbelt_ro',
        baseEnv: {
          PATH: '/usr/bin:/bin',
          MEC_CORE_TOKEN: 'core_master_secret',
          MEC_SESSION_TOKEN: 'ambient_should_strip',
        },
        envAllowlist: {
          MEC_SESSION_TOKEN: 'aiust_v1.claude.sess',
          MEC_MCP_SESSION_TOKEN: 'aiust_v1.claude.mcp',
        },
      })
      assert.equal(claudeTokenSpec.env.MEC_SESSION_TOKEN, 'aiust_v1.claude.sess')
      assert.equal(claudeTokenSpec.env.MEC_MCP_SESSION_TOKEN, 'aiust_v1.claude.mcp')
      assert.equal(claudeTokenSpec.env.MEC_CORE_TOKEN, undefined)
    } finally {
      rmSync(tokTmp, { recursive: true, force: true })
    }
  })

  it('forbids nested srt wrapping Codex or Claude and injects shadow-memory & Claude permissions.deny flags', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-native-specs-')))
    try {
      const fakeHome = join(tmp, 'home')
      const workBrainDir = join(fakeHome, '.mec', 'brains', 'work-brain')
      mkdirSync(workBrainDir, { recursive: true })

      // Nested srt forbidden for Codex & Claude
      assert.throws(
        () => buildCodexSandboxSpec({ cwd: tmp, homeDir: fakeHome, sandboxTier: 'srt' }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )
      assert.throws(
        () => buildClaudeSandboxSpec({ cwd: tmp, homeDir: fakeHome, sandboxTier: 'srt' }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )
      assert.throws(
        () =>
          buildCodexSandboxSpec({
            cwd: tmp,
            homeDir: fakeHome,
            sandboxTier: 'seatbelt_ro',
            baseEnv: { PATH: '/usr/bin', SRT_ACTIVE: '1' },
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )

      const codexAdapter = new CodexRuntimeAdapter()
      await assert.rejects(
        () => codexAdapter.probe({ sandboxTier: 'srt' }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )
      const claudeAdapter = new ClaudeRuntimeAdapter()
      await assert.rejects(
        () => claudeAdapter.probe({ sandboxTier: 'srt' }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )

      // L4 rejected for external runtimes
      assert.throws(
        () =>
          buildCodexSandboxSpec({
            cwd: tmp,
            homeDir: fakeHome,
            sandboxTier: 'seatbelt_ro',
            maxSensitivity: 'l4',
          }),
        (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
      )

      // Codex native spec
      const codexSpec = buildCodexSandboxSpec({
        cwd: tmp,
        homeDir: fakeHome,
        workBrainDir,
        sandboxTier: 'seatbelt_ro',
      })
      for (const flag of CODEX_DISABLE_SHADOW_MEMORY_FLAGS) {
        assert.ok(codexSpec.args.includes(flag), `Expected Codex arg ${flag}`)
      }
      assert.ok(codexSpec.args.includes('--add-dir'))
      assert.ok(codexSpec.args.includes(workBrainDir))
      assert.equal(existsSync(join(codexSpec.codexHomeDir, 'config.toml')), true)
      const cfg = readFileSync(join(codexSpec.codexHomeDir, 'config.toml'), 'utf8')
      assert.match(cfg, /memories = false/)
      assert.match(cfg, /generate_memories = false/)
      assert.match(cfg, /use_memories = false/)

      // Claude native spec (without workBrainDir: broad ~/.aiu-spy/** deny; with workBrainDir: granular + allow)
      const claudeNoWork = buildClaudeSandboxSpec({
        cwd: tmp,
        homeDir: fakeHome,
        sandboxTier: 'seatbelt_ro',
      })
      assert.equal(claudeNoWork.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
      assert.equal(claudeNoWork.settings.autoMemoryEnabled, false)
      assert.equal(claudeNoWork.settings.sandbox.autoAllowBashIfSandboxed, false)
      assert.ok(claudeNoWork.settings.permissions.deny.includes('Bash'))
      assert.ok(claudeNoWork.settings.permissions.deny.includes('Glob'))
      assert.ok(claudeNoWork.settings.permissions.deny.includes('Grep'))
      assert.ok(claudeNoWork.settings.permissions.deny.includes('WebFetch'))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.mec')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.aiu-spy')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.ssh')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.aws')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.config', 'gh')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, 'Library', 'Keychains')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.gnupg')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.superagent')}/**)`))
      assert.ok(claudeNoWork.settings.permissions.deny.includes(`Read(${join(fakeHome, '.codex', 'aiu-app-home')}/**)`))
      assert.ok(
        claudeNoWork.settings.permissions.deny.includes(
          `Read(${join(fakeHome, '.local', 'share', 'aiu', 'data', 'gateway')}/**)`,
        ),
      )

      const claudeWithWork = buildClaudeSandboxSpec({
        cwd: tmp,
        homeDir: fakeHome,
        workBrainDir,
        sandboxTier: 'seatbelt_rw',
      })
      assert.equal(claudeWithWork.permissionMode, 'acceptEdits')
      assert.equal(claudeWithWork.settings.sandbox.autoAllowBashIfSandboxed, true)
      assert.ok(claudeWithWork.settings.permissions.allow.includes(`Read(${workBrainDir}/**)`))
      assert.ok(
        claudeWithWork.settings.permissions.deny.includes(
          `Read(${join(fakeHome, '.mec', 'brains', 'private-brain')}/**)`,
        ),
      )
      assert.ok(
        claudeWithWork.settings.permissions.deny.includes(
          `Read(${join(fakeHome, '.mec', 'certs')}/**)`,
        ),
      )
      assert.ok(
        claudeWithWork.settings.permissions.deny.includes(
          `Read(${join(fakeHome, '.aiu-spy')}/**)`,
        ),
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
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

      // Honest Claude canary probe must test Claude CLI directly (not substitute sandbox-exec)
      const claudeCalls: string[] = []
      const claudeFailingProbe = await runDeterministicCanaryProbe({
        runtimeId: 'claude',
        sandboxTier: 'seatbelt_ro',
        cwd: tmp,
        binaryResolver: (bin) => `/mock/${bin}`,
        runner: async (cmd, args) => {
          claudeCalls.push(`${cmd} ${args.join(' ')}`)
          return { exitCode: 127, stdout: '', stderr: 'claude missing' }
        },
      })
      assert.equal(claudeFailingProbe.passed, false)
      assert.ok(claudeCalls.some((c) => c.includes('/mock/claude') && c.includes('--settings')))

      // Missing binary fails closed
      await assert.rejects(
        () =>
          assertDeterministicCanaryProbe({
            runtimeId: 'codex',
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
  it('AcpRuntimeAdapter handles initialize, session/new, session/prompt, steer, abort, dispose inside Seatbelt', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-acp-')))
    const scriptPath = join(tmp, 'mock-acp.mjs')
    writeFileSync(
      scriptPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeSessionId = 'acp_sess_42';
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'search_events', rawInput: { q: 'status' } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', rawOutput: { count: 1 } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP reply ok' } } },
    });
    // Keep prompt open until steer or cancel so we can test live steer & abort
    if (msg.params?.prompt?.[0]?.text?.includes('finish')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', text: 'ACP reply ok' } });
    } else {
      globalThis.__pendingPromptId = msg.id;
    }
  } else if (msg.method === 'session/steer') {
    const frames = [
      { jsonrpc: '2.0', id: msg.id, result: { ok: true } },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' steered:' + msg.params.message } } },
      },
      ...(globalThis.__pendingPromptId
        ? [{ jsonrpc: '2.0', id: globalThis.__pendingPromptId, result: { stopReason: 'end_turn', text: 'done' } }]
        : []),
    ];
    globalThis.__pendingPromptId = null;
    process.stdout.write(frames.map((f) => JSON.stringify(f)).join('\\n') + '\\n');
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: { model: msg.params.modelId ?? msg.params.model } });
  } else if (msg.method === 'session/cancel') {
    process.exit(0);
  }
});
`,
      'utf8',
    )

    const adapter = new AcpRuntimeAdapter({
      wrapWithSeatbelt: !NESTED_SEATBELT,
      probeRunner: NESTED_SEATBELT ? makeMockDualControlRunner() : undefined,
    })
    const probe = await adapter.probe({ cwd: tmp, sandboxTier: 'seatbelt_ro' })
    assert.equal(probe.canaryPassed, true)

    const handle = await adapter.start({
      sessionId: 'sess_acp_1',
      runId: 'run_1',
      cwd: tmp,
      command: process.execPath,
      commandArgs: [scriptPath],
      prompt: 'check status',
      sandboxTier: 'seatbelt_ro',
    })

    try {
      assert.ok(handle.pid && handle.pid > 0)
      assert.equal(handle.pgid, handle.pid)
      assert.equal(handle.nativeSessionId, 'acp_sess_42')

      const initialEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'delta' && ev.channel === 'output',
      )
      assert.ok(initialEvents.some((e) => e.type === 'started'))
      assert.ok(initialEvents.some((e) => e.type === 'delta' && e.channel === 'reasoning'))
      assert.ok(initialEvents.some((e) => e.type === 'tool_call' && e.toolName === 'search_events'))
      assert.ok(initialEvents.some((e) => e.type === 'tool_result'))

      // Mid-turn switchModel defers to pending_on_idle, then applies automatically when turn finishes
      const midTurnSwitch = await adapter.switchModel(handle, 'openai/gpt-5')
      assert.equal(midTurnSwitch.status, 'pending_on_idle')

      await adapter.steer(handle, { message: 'wrap up', action: 'conclude_now' })
      const allEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'model_switched' && ev.status === 'applied',
      )
      const steeredIdx = allEvents.findIndex((e) => e.type === 'steered')
      const completedIdx = allEvents.findIndex((e) => e.type === 'completed')
      assert.ok(steeredIdx >= 0, 'Expected steered event')
      assert.ok(completedIdx >= 0, 'Expected completed event')
      assert.ok(steeredIdx < completedIdx, `Expected steered (${steeredIdx}) before completed (${completedIdx})`)
      assert.ok(
        allEvents.some(
          (e) => e.type === 'model_switched' && e.status === 'pending_on_idle' && e.model === 'openai/gpt-5',
        ),
      )
      assert.ok(
        allEvents.some(
          (e) => e.type === 'model_switched' && e.status === 'applied' && e.model === 'openai/gpt-5',
        ),
      )

      // Idle switchModel applies immediately
      const idleSwitch = await adapter.switchModel(handle, 'anthropic/claude-sonnet-4-5')
      assert.equal(idleSwitch.status, 'applied')
      assert.equal(idleSwitch.appliedModel, 'anthropic/claude-sonnet-4-5')

      await adapter.abort(handle, 'user_stop')
      const aborted = await collectEvents(adapter.events(handle), (ev) => ev.type === 'aborted')
      assert.ok(aborted.some((e) => e.type === 'aborted'))
    } finally {
      await adapter.dispose(handle)
      assert.equal(isProcessAlive(handle.pid!), false)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('ClaudeRuntimeAdapter enforces stream-json flags, permissions.deny Read(...), steer, and abort', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-claude-')))
    const fakeHome = join(tmp, 'home')
    const workBrainDir = join(fakeHome, '.mec', 'brains', 'work-brain')
    mkdirSync(workBrainDir, { recursive: true })
    const captureDir = join(tmp, 'session-tmp')
    const argsCapturePath = join(captureDir, 'claude-args.json')
    const scriptPath = join(tmp, 'mock-claude.mjs')

    writeFileSync(
      scriptPath,
      `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.0-mock\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify({ argv: process.argv.slice(2), disableAutoMem: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, xToken: process.env.X_MEC_TOKEN ?? null }), 'utf8');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
send({ type: 'system', subtype: 'init', session_id: 'claude_nat_99' });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turn = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  turn++;
  if (turn === 1) {
    send({ type: 'assistant', session_id: 'claude_nat_99', message: { content: [{ type: 'thinking', thinking: 'analyzing' }, { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file: 'README.md' } }] } });
    send({ type: 'user', session_id: 'claude_nat_99', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } });
    send({ type: 'assistant', session_id: 'claude_nat_99', message: { content: [{ type: 'text', text: 'first turn output: ' + msg.message.content }] } });
  } else {
    send({ type: 'assistant', session_id: 'claude_nat_99', message: { content: [{ type: 'text', text: 'steered output: ' + msg.message.content }] } });
    send({ type: 'result', subtype: 'success', session_id: 'claude_nat_99', is_error: false, result: 'claude complete', usage: { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 50, total_tokens: 200 } });
  }
});
`,
      'utf8',
    )
    chmodSync(scriptPath, 0o755)

    const adapter = new ClaudeRuntimeAdapter({
      defaultCommand: scriptPath,
      binaryResolver: (bin) => {
        if (bin === scriptPath || bin === 'claude') return scriptPath
        if (bin === '/usr/bin/sandbox-exec' || bin === 'sandbox-exec') return '/usr/bin/sandbox-exec'
        return null
      },
      probeRunner: NESTED_SEATBELT ? makeMockDualControlRunner() : undefined,
      wrapWithSeatbelt: !NESTED_SEATBELT,
    })

    const probe = await adapter.probe({ cwd: tmp, homeDir: fakeHome, workBrainDir })
    assert.equal(probe.available, true)
    assert.equal(probe.canaryPassed, true)

    const handle = await adapter.start({
      sessionId: 'sess_claude_1',
      sessionTmpDir: captureDir,
      runId: 'run_1',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      command: scriptPath,
      prompt: 'hello claude',
      sandboxTier: 'seatbelt_ro',
      baseEnv: { ...process.env, X_MEC_TOKEN: 'leaked_token_should_strip' },
    })

    try {
      const firstEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'delta' && ev.channel === 'output',
      )
      assert.equal(handle.nativeSessionId, 'claude_nat_99')
      assert.ok(firstEvents.some((e) => e.type === 'tool_call' && e.toolName === 'Read'))
      assert.ok(firstEvents.some((e) => e.type === 'tool_result' && e.toolName === 'Read'))

      await adapter.steer(handle, { message: 'add summary', action: 'steer' })
      const finalEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'completed',
      )
      assert.ok(finalEvents.some((e) => e.type === 'steered'))
      assert.ok(finalEvents.some((e) => e.type === 'completed' && e.nativeSessionId === 'claude_nat_99'))

      const captured = JSON.parse(readFileSync(argsCapturePath, 'utf8')) as {
        argv: string[]
        disableAutoMem: string
        xToken: string | null
      }
      assert.equal(captured.disableAutoMem, '1')
      assert.equal(captured.xToken, null)
      assert.ok(captured.argv.includes('--output-format'))
      assert.ok(captured.argv.includes('stream-json'))
      assert.ok(captured.argv.includes('--input-format'))
      assert.ok(captured.argv.includes('--permission-mode'))
      assert.ok(captured.argv.includes('dontAsk'))
      const settingsIdx = captured.argv.indexOf('--settings')
      assert.ok(settingsIdx >= 0)
      const parsedSettings = JSON.parse(captured.argv[settingsIdx + 1]!) as {
        autoMemoryEnabled: boolean
        permissions: { deny: string[]; allow: string[] }
      }
      assert.equal(parsedSettings.autoMemoryEnabled, false)
      assert.ok(parsedSettings.permissions.deny.some((r) => r.includes('private-brain')))
      assert.ok(parsedSettings.permissions.deny.some((r) => r.includes('.ssh')))
      assert.ok(parsedSettings.permissions.allow.some((r) => r.includes('work-brain')))
    } finally {
      await adapter.dispose(handle)
      assert.equal(isProcessAlive(handle.pid!), false)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('CodexRuntimeAdapter runs native app-server protocol with shadow-memory disabled and handles steer/abort', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-codex-')))
    const fakeHome = join(tmp, 'home')
    const workBrainDir = join(fakeHome, '.mec', 'brains', 'work-brain')
    const codexHomeDir = join(fakeHome, '.mec', 'codex-home')
    mkdirSync(workBrainDir, { recursive: true })
    const argsCapturePath = join(tmp, 'codex-args.json')
    const scriptPath = join(tmp, 'mock-codex.mjs')

    writeFileSync(
      scriptPath,
      `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
// Handle codex sandbox subcommand if invoked by canary probe against mock binary
if (process.argv[2] === 'sandbox') {
  const target = process.argv[process.argv.length - 1] ?? '';
  if (target.includes('.ssh') || target.includes('private-brain') || target.includes('canary-deny')) {
    process.stderr.write('Operation not permitted\\n');
    process.exit(1);
  }
  if (fs.existsSync(target)) {
    process.stdout.write(fs.readFileSync(target, 'utf8'));
    process.exit(0);
  }
  process.stderr.write('Operation not permitted\\n');
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME, feishuSecret: process.env.FEISHU_SECRET ?? null }), 'utf8');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/0.172.0' } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr_codex_77' } });
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_1' } });
    send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: 'checking files' } });
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'it_1', type: 'commandExecution', command: 'ls' } } });
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'it_1', type: 'commandExecution', exitCode: 0, aggregatedOutput: 'ok' } } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'codex draft ' } });
  } else if (msg.method === 'turn/steer') {
    // Coalesce RPC response + delta + turn/completed into a single stdout write chunk to exercise ordering
    const frames = [
      { jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_1' } },
      { jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'steered final' } },
      { jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'completed' } } },
    ];
    process.stdout.write(frames.map((f) => JSON.stringify(f)).join('\\n') + '\\n');
  } else if (msg.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: msg.id, result: { interrupted: true } });
    process.exit(0);
  }
});
`,
      'utf8',
    )
    chmodSync(scriptPath, 0o755)

    const adapter = new CodexRuntimeAdapter({
      defaultCommand: scriptPath,
      probeRunner: NESTED_SEATBELT ? makeMockDualControlRunner() : undefined,
      wrapWithSeatbelt: !NESTED_SEATBELT,
    })
    // Probe also works against the real host codex CLI (with dual-control runner fallback in nested seatbelt)
    const realAdapter = new CodexRuntimeAdapter({
      probeRunner: NESTED_SEATBELT ? makeMockDualControlRunner() : undefined,
    })
    const probe = await realAdapter.probe({ cwd: tmp, homeDir: fakeHome, workBrainDir })
    assert.equal(probe.available, true)
    assert.equal(probe.canaryPassed, true)

    const handle = await adapter.start({
      sessionId: 'sess_codex_1',
      runId: 'run_1',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      codexHomeDir,
      command: scriptPath,
      prompt: 'inspect repo',
      sandboxTier: 'seatbelt_rw',
      baseEnv: { ...process.env, FEISHU_SECRET: 'secret_should_strip' },
    })

    try {
      assert.equal(handle.nativeSessionId, 'thr_codex_77')
      const firstEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'delta' && ev.channel === 'output',
      )
      assert.ok(firstEvents.some((e) => e.type === 'started' && e.nativeSessionId === 'thr_codex_77'))
      assert.ok(firstEvents.some((e) => e.type === 'tool_call' && e.toolName === 'shell'))
      assert.ok(firstEvents.some((e) => e.type === 'tool_result' && e.isError === false))

      await adapter.steer(handle, { message: 'finish now', action: 'conclude_now' })
      const finalEvents = await collectEvents(
        adapter.events(handle),
        (ev) => ev.type === 'completed',
      )
      const steeredIdx = finalEvents.findIndex((e) => e.type === 'steered')
      const completedIdx = finalEvents.findIndex((e) => e.type === 'completed' && e.text === 'codex draft steered final')
      assert.ok(steeredIdx >= 0, 'Expected steered event')
      assert.ok(completedIdx >= 0, 'Expected completed event')
      assert.ok(steeredIdx < completedIdx, `Expected steered (${steeredIdx}) before completed (${completedIdx})`)

      const captured = JSON.parse(readFileSync(argsCapturePath, 'utf8')) as {
        argv: string[]
        codexHome: string
        feishuSecret: string | null
      }
      assert.equal(captured.codexHome, codexHomeDir)
      assert.equal(captured.feishuSecret, null)
      const appServerIdx = captured.argv.indexOf('app-server')
      const memIdx = captured.argv.indexOf('features.memories=false')
      assert.ok(appServerIdx > 0 && memIdx > 0 && memIdx < appServerIdx)
      assert.ok(captured.argv.includes('--add-dir'))
      assert.ok(captured.argv.includes(workBrainDir))

      await adapter.abort(handle, 'done')
      const aborted = await collectEvents(adapter.events(handle), (ev) => ev.type === 'aborted')
      assert.ok(aborted.some((e) => e.type === 'aborted'))
    } finally {
      await adapter.dispose(handle)
      assert.equal(isProcessAlive(handle.pid!), false)
      rmSync(tmp, { recursive: true, force: true })
    }
  })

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

  it('exposes Orca capabilities() matrix and ComputerProvider tier resolution across all 5 adapters', () => {
    const claude = new ClaudeRuntimeAdapter()
    const codex = new CodexRuntimeAdapter()
    const acp = new AcpRuntimeAdapter()
    const pty = new PtyRuntimeAdapter()
    const microvm = new MicroVmRuntimeAdapter()

    assert.equal(getRuntimeCapabilities(claude).supportsHotModelSwitch, false)
    assert.equal(getRuntimeCapabilities(claude).supportsNativeFork, true)
    assert.equal(getRuntimeCapabilities(claude).supportsAskMode, true)
    assert.equal(getRuntimeCapabilities(claude).supportsTokenUsage, true)
    assert.equal(getRuntimeCapabilities(claude).supportsStreaming, true)
    assert.equal(getRuntimeCapabilities(claude).defaultSandboxTier, 'seatbelt_ro')

    assert.equal(getRuntimeCapabilities(codex).supportsHotModelSwitch, false)
    assert.equal(getRuntimeCapabilities(codex).supportsNativeFork, true)
    assert.equal(getRuntimeCapabilities(codex).supportsAskMode, true)
    assert.equal(getRuntimeCapabilities(codex).supportsTokenUsage, true)
    assert.ok(getRuntimeCapabilities(codex).supportedWorkspacePermissions.includes('auto_review'))
    assert.ok(getRuntimeCapabilities(codex).supportedWorkspacePermissions.includes('ask'))

    assert.equal(getRuntimeCapabilities(acp).supportsHotModelSwitch, true)
    assert.equal(getRuntimeCapabilities(acp).supportsPendingOnIdleModelSwitch, true)
    assert.equal(getRuntimeCapabilities(acp).supportsNativeFork, false)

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
      runtimeId: 'codex',
      preferredTier: 'microvm',
      hasContainerCli: false,
      readOnly: false,
    })
    assert.equal(degradedMicrovm.provider.kind, 'local_seatbelt')
    assert.equal(degradedMicrovm.tier, 'seatbelt_rw')
    assert.equal(degradedMicrovm.degraded, true)
  })

  it('enforces input.timeoutMs hard timer and terminateProcessGroup across runtime adapters', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'b1-timeout-')))
    try {
      // 1. AcpRuntimeAdapter timeout
      const hungAcp = join(tmp, 'hung-acp.mjs')
      writeFileSync(
        hungAcp,
        `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp_t' } });
  // intentionally never reply to session/prompt
});
setInterval(() => {}, 10000);
`,
        'utf8',
      )
      const acp = new AcpRuntimeAdapter({ wrapWithSeatbelt: false })
      const acpHandle = await acp.start({
        sessionId: 'sess_acp_timeout',
        runId: 'run_t',
        cwd: tmp,
        command: process.execPath,
        commandArgs: [hungAcp],
        prompt: 'hang',
        sandboxTier: 'seatbelt_ro',
        skipCanary: true,
        timeoutMs: 120,
      })
      const acpEvents = await collectEvents(acp.events(acpHandle), (ev) => ev.type === 'exited', 4_000)
      assert.ok(acpEvents.some((e) => e.type === 'error' && e.code === 'timeout'))
      assert.ok(acpEvents.some((e) => e.type === 'aborted' && e.reason.startsWith('timeout:')))
      assert.equal(isProcessAlive(acpHandle.pid!), false)
      await acp.dispose(acpHandle)

      // 2. ClaudeRuntimeAdapter timeout
      const hungClaude = join(tmp, 'hung-claude.mjs')
      writeFileSync(
        hungClaude,
        `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c_t' }) + '\\n');
setInterval(() => {}, 10000);
`,
        'utf8',
      )
      chmodSync(hungClaude, 0o755)
      const claude = new ClaudeRuntimeAdapter({ defaultCommand: hungClaude, wrapWithSeatbelt: !NESTED_SEATBELT })
      const claudeHandle = await claude.start({
        sessionId: 'sess_claude_timeout',
        runId: 'run_t',
        cwd: tmp,
        command: hungClaude,
        prompt: 'hang',
        sandboxTier: 'seatbelt_ro',
        skipCanary: true,
        timeoutMs: 120,
      })
      const claudeEvents = await collectEvents(claude.events(claudeHandle), (ev) => ev.type === 'exited', 4_000)
      assert.ok(claudeEvents.some((e) => e.type === 'error' && e.code === 'timeout'))
      assert.ok(claudeEvents.some((e) => e.type === 'aborted' && e.reason.startsWith('timeout:')))
      assert.equal(isProcessAlive(claudeHandle.pid!), false)
      await claude.dispose(claudeHandle)

      // 3. CodexRuntimeAdapter timeout
      const hungCodex = join(tmp, 'hung-codex.mjs')
      writeFileSync(
        hungCodex,
        `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'thread/start') send({ jsonrpc: '2.0', id: m.id, result: { threadId: 'thr_t' } });
  else if (m.method === 'turn/start') send({ jsonrpc: '2.0', id: m.id, result: { turnId: 'turn_t' } });
});
setInterval(() => {}, 10000);
`,
        'utf8',
      )
      chmodSync(hungCodex, 0o755)
      const codex = new CodexRuntimeAdapter({ defaultCommand: hungCodex, wrapWithSeatbelt: !NESTED_SEATBELT })
      const codexHandle = await codex.start({
        sessionId: 'sess_codex_timeout',
        runId: 'run_t',
        cwd: tmp,
        homeDir: join(tmp, 'home'),
        codexHomeDir: join(tmp, 'codex-home'),
        command: hungCodex,
        prompt: 'hang',
        sandboxTier: 'seatbelt_ro',
        skipCanary: true,
        timeoutMs: 120,
      })
      const codexEvents = await collectEvents(codex.events(codexHandle), (ev) => ev.type === 'exited', 4_000)
      assert.ok(codexEvents.some((e) => e.type === 'error' && e.code === 'timeout'))
      assert.ok(codexEvents.some((e) => e.type === 'aborted' && e.reason.startsWith('timeout:')))
      assert.equal(isProcessAlive(codexHandle.pid!), false)
      await codex.dispose(codexHandle)

      // 4. PtyRuntimeAdapter timeout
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

  it('wraps Claude & Codex in outer Seatbelt on macOS (with inner nesting disabled) and bwrap on Linux, injecting loopback proxy + CA env', async (t) => {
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

    // 2. ClaudeRuntimeAdapter on darwin wraps in /usr/bin/sandbox-exec with inner sandbox.enabled=false
    const claudeSpawns: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> = []
    const claudeMac = new ClaudeRuntimeAdapter({
      platform: 'darwin',
      binaryResolver: (bin) => {
        if (bin.endsWith('sandbox-exec')) return '/usr/bin/sandbox-exec'
        if (bin === 'claude') return '/usr/local/bin/claude'
        return null
      },
      spawnFn: (cmd, args, opts) => {
        claudeSpawns.push({ cmd, args: [...args], env: opts.env as Record<string, string | undefined> })
        const child = makeFakeChild(() => {
          child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'c_outer_1', is_error: false, result: 'ok' }) + '\n')
          queueMicrotask(() => child.emit('close', 0, null))
        })
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c_outer_1' }) + '\n')
        })
        return child
      },
    })
    const cHandle = await claudeMac.start({
      sessionId: 'sess_c_outer',
      runId: 'run_c_outer',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      prompt: 'hi',
      sandboxTier: 'seatbelt_ro',
      loopbackProxyPort: 45123,
      caCertPath,
      egressSessionToken: 'aiust_v1.outer.claude',
      skipCanary: true,
    })
    await collectEvents(claudeMac.events(cHandle), (e) => e.type === 'exited')
    assert.equal(claudeSpawns.length, 1)
    assert.equal(claudeSpawns[0]!.cmd, '/usr/bin/sandbox-exec')
    assert.equal(claudeSpawns[0]!.args[0], '-p')
    const claudeProfile = claudeSpawns[0]!.args[1]!
    assert.ok(claudeProfile.includes('(allow network-outbound (remote ip "localhost:45123"))'))
    assert.equal(claudeProfile.includes('localhost:*'), false)
    assert.ok(claudeProfile.includes(`.ssh`))
    assert.ok(claudeProfile.includes(`private-brain`))
    assert.ok(claudeProfile.includes(`(allow file-read* (literal "${caCertPath}"))`))
    assert.equal(claudeSpawns[0]!.args[2], 'claude')
    const cSettingsIdx = claudeSpawns[0]!.args.indexOf('--settings')
    const cSettings = JSON.parse(claudeSpawns[0]!.args[cSettingsIdx + 1]!) as {
      sandbox: { enabled: boolean }
      permissions: { deny: string[] }
    }
    assert.equal(cSettings.sandbox.enabled, false, 'Inner Claude Seatbelt must disable when outer Seatbelt wraps')
    assert.ok(cSettings.permissions.deny.includes('Bash'))
    assert.ok(cSettings.permissions.deny.includes('WebFetch'))
    assert.equal(claudeSpawns[0]!.env.HTTP_PROXY, 'http://mec:aiust_v1.outer.claude@127.0.0.1:45123')
    assert.equal(claudeSpawns[0]!.env.HTTPS_PROXY, 'http://mec:aiust_v1.outer.claude@127.0.0.1:45123')
    assert.equal(claudeSpawns[0]!.env.http_proxy, claudeSpawns[0]!.env.HTTP_PROXY)
    assert.equal(claudeSpawns[0]!.env.GIT_SSL_CAINFO, caCertPath)
    assert.equal(claudeSpawns[0]!.env.MEC_EGRESS_PROXY_PORT, '45123')
    assert.equal(cHandle.appliedEvidence, 'claude_seatbelt_dontAsk')

    // 3. CodexRuntimeAdapter on darwin wraps in /usr/bin/sandbox-exec with inner danger-full-access & preserved approvalPolicy
    const codexSpawns: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined>; rpcSandboxes: string[]; approvalPolicies: string[] }> = []
    const codexMac = new CodexRuntimeAdapter({
      platform: 'darwin',
      binaryResolver: (bin) => {
        if (bin.endsWith('sandbox-exec')) return '/usr/bin/sandbox-exec'
        if (bin === 'codex') return '/usr/local/bin/codex'
        return null
      },
      spawnFn: (cmd, args, opts) => {
        const rec = { cmd, args: [...args], env: opts.env as Record<string, string | undefined>, rpcSandboxes: [] as string[], approvalPolicies: [] as string[] }
        codexSpawns.push(rec)
        const child = makeFakeChild((line) => {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
          } else if (msg.method === 'thread/start') {
            if (typeof msg.params?.sandbox === 'string') rec.rpcSandboxes.push(msg.params.sandbox)
            if (typeof msg.params?.approvalPolicy === 'string') rec.approvalPolicies.push(msg.params.approvalPolicy)
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr_outer_1' } }) + '\n')
          } else if (msg.method === 'turn/start') {
            if (typeof msg.params?.approvalPolicy === 'string') rec.approvalPolicies.push(msg.params.approvalPolicy)
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turnId: 't_1' } }) + '\n')
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 't_1' } }) + '\n')
          }
        })
        return child
      },
    })
    const xHandle = await codexMac.start({
      sessionId: 'sess_x_outer',
      runId: 'run_x_outer',
      cwd: tmp,
      homeDir: fakeHome,
      workBrainDir,
      prompt: 'hi',
      sandboxTier: 'seatbelt_rw',
      workspacePermission: 'ask',
      loopbackProxyPort: 45123,
      caCertPath,
      egressSessionToken: 'aiust_v1.outer.codex',
      skipCanary: true,
    })
    await collectEvents(codexMac.events(xHandle), (e) => e.type === 'completed')
    await codexMac.dispose(xHandle)
    assert.equal(codexSpawns.length, 1)
    assert.equal(codexSpawns[0]!.cmd, '/usr/bin/sandbox-exec')
    assert.equal(codexSpawns[0]!.args[0], '-p')
    const codexProfile = codexSpawns[0]!.args[1]!
    assert.ok(codexProfile.includes('(allow network-outbound (remote ip "localhost:45123"))'))
    assert.equal(codexProfile.includes('localhost:*'), false)
    assert.ok(codexProfile.includes(`codex-home`))
    assert.ok(codexSpawns[0]!.args.includes('sandbox_mode="danger-full-access"'))
    assert.deepEqual(codexSpawns[0]!.rpcSandboxes, ['danger-full-access'])
    assert.ok(codexSpawns[0]!.approvalPolicies.includes('on-request'))
    assert.equal(codexSpawns[0]!.env.HTTP_PROXY, 'http://mec:aiust_v1.outer.codex@127.0.0.1:45123')
    assert.equal(codexSpawns[0]!.env.GIT_SSL_CAINFO, caCertPath)
    assert.equal(xHandle.appliedEvidence, 'codex_seatbelt_workspace-write_on-request')

    // 4. Linux bwrap wrapping for AcpRuntimeAdapter & PtyRuntimeAdapter (fail-closed when bwrap absent)
    const acpLinuxAbsent = new AcpRuntimeAdapter({
      platform: 'linux',
      binaryResolver: () => null,
    })
    await assert.rejects(
      () => acpLinuxAbsent.start({
        sessionId: 's_acp_linux_fail',
        runId: 'r_1',
        cwd: tmp,
        command: '/bin/echo',
        prompt: 'hi',
        sandboxTier: 'seatbelt_ro',
        skipCanary: true,
      }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'missing_dependency',
    )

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
    const pLinuxHandle = await ptyLinux.start({
      sessionId: 's_pty_linux',
      runId: 'r_1',
      cwd: tmp,
      homeDir: fakeHome,
      command: '/bin/sh',
      prompt: 'hi',
      sandboxTier: 'srt',
      udsProxySocketPath: udsSock,
      caCertPath,
      egressSessionToken: 'aiust_v1.linux.pty',
      skipCanary: true,
    })
    await collectEvents(ptyLinux.events(pLinuxHandle), (e) => e.type === 'exited')
    assert.equal(ptyLinuxSpawns.length, 1)
    assert.equal(ptyLinuxSpawns[0]!.cmd, '/usr/bin/bwrap')
    assert.ok(ptyLinuxSpawns[0]!.args.includes('--unshare-net'))
    assert.ok(ptyLinuxSpawns[0]!.args.includes(udsSock))
    assert.equal(ptyLinuxSpawns[0]!.env.SSL_CERT_FILE, caCertPath)
    assert.equal(ptyLinuxSpawns[0]!.env.MEC_EGRESS_PROXY_PORT, '18080')
  })
})
