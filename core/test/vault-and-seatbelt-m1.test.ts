import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { createCodingTools, runInSandbox } from '../../packs/coding/code-tools.ts'
import { HookBus } from '../hooks/bus.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { buildHomeReadBlocklist, buildSeatbeltProfile } from '../runtime/sandbox/seatbelt.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { createSecretVault, HeadlessFileVault, VAULT_DENIED_PATH_PATTERNS } from '../security/vault.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin') return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

describe('M1 Security Hardening: Vault, Seatbelt Mach Whitelist, Coding Tool & ToolPlane Sandbox', () => {
  it('retires /usr/bin/security spawning, supports Swift host injection + 0600 HeadlessFileVault, and exports VAULT_DENIED_PATH_PATTERNS', () => {
    const vaultSource = readFileSync(join(process.cwd(), 'core/security/vault.ts'), 'utf8')
    assert.equal(vaultSource.includes('/usr/bin/security'), false)

    assert.ok(VAULT_DENIED_PATH_PATTERNS.includes('**/vault.enc.json'))
    assert.ok(VAULT_DENIED_PATH_PATTERNS.includes('**/vault.master.key'))
    assert.ok(VAULT_DENIED_PATH_PATTERNS.some((p) => p.includes('super-agent.sqlite')))

    const tmp = mkdtempSync(join(tmpdir(), 'm1-vault-'))
    try {
      const encPath = join(tmp, 'vault.enc.json')
      const keyPath = join(tmp, 'vault.master.key')

      // 1. HeadlessFileVault with 0600 vault.master.key
      const vault = createSecretVault({
        backend: 'file',
        fallbackFilePath: encPath,
        fallbackKeyFilePath: keyPath,
      })
      vault.setSecret('openai/key', 'sk-m1-secret-1234')
      assert.equal(statSync(encPath).mode & 0o777, 0o600)
      assert.equal(statSync(keyPath).mode & 0o777, 0o600)
      assert.equal(vault.getSecret('openai/key'), 'sk-m1-secret-1234')

      // Fail closed when vault.master.key has group/other permissions (0644)
      chmodSync(keyPath, 0o644)
      const reopened = new HeadlessFileVault({ filePath: encPath, keyFilePath: keyPath })
      assert.throws(() => reopened.getSecret('openai/key'), /insecure permissions/i)
      chmodSync(keyPath, 0o600)

      // Fail closed when vault.enc.json has group/other permissions (0640)
      chmodSync(encPath, 0o640)
      assert.throws(() => reopened.getSecret('openai/key'), /insecure permissions/i)
      chmodSync(encPath, 0o600)

      // 2. Swift Host Injection via MEC_VAULT_SECRETS_JSON & MEC_VAULT_MASTER_KEY
      const rawMaster = Buffer.alloc(32, 7).toString('base64')
      const hostVault = createSecretVault({
        backend: 'auto',
        fallbackFilePath: join(tmp, 'host-vault.enc.json'),
        fallbackKeyFilePath: join(tmp, 'host-vault.master.key'),
        env: {
          MEC_VAULT_MASTER_KEY: rawMaster,
          MEC_VAULT_SECRETS_JSON: JSON.stringify({ 'anthropic/key': 'sk-ant-host-injected' }),
        },
      })
      assert.equal(hostVault.getSecret('anthropic/key'), 'sk-ant-host-injected')
      hostVault.setSecret('github/pat', 'ghp_host_written')
      assert.equal(existsSync(join(tmp, 'host-vault.master.key')), false)
      const reopenByEnvKey = createSecretVault({
        backend: 'file',
        fallbackFilePath: join(tmp, 'host-vault.enc.json'),
        fallbackKeyFilePath: join(tmp, 'host-vault.master.key'),
        env: { MEC_VAULT_MASTER_KEY: rawMaster },
      })
      assert.equal(reopenByEnvKey.getSecret('github/pat'), 'ghp_host_written')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces minimal Seatbelt mach-lookup whitelist, explicit SecurityServer/pasteboard/accessibility denies, and blocks vault.master.key', { skip: process.platform !== 'darwin' }, () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'm1-seatbelt-')))
    try {
      const fakeHome = join(tmp, 'home')
      const workspace = join(tmp, 'workspace')
      const mecDir = join(fakeHome, '.mec')
      mkdirSync(workspace, { recursive: true })
      mkdirSync(mecDir, { recursive: true })
      writeFileSync(join(workspace, 'vault.master.key'), 'MASTER_KEY_SHOULD_BE_BLOCKED', 'utf8')
      writeFileSync(join(mecDir, 'vault.master.key'), 'HOME_MASTER_KEY_BLOCKED', 'utf8')
      writeFileSync(join(mecDir, 'vault.enc.json'), '{"iv":"x"}', 'utf8')
      writeFileSync(join(mecDir, 'super-agent.sqlite-wal'), 'WAL_BLOCKED', 'utf8')

      const blocklist = buildHomeReadBlocklist({ homeDir: fakeHome, cwd: workspace })
      assert.ok(blocklist.claudeDenyRules.includes('Read(**/vault.master.key)'))
      assert.ok(blocklist.claudeDenyRules.includes('Read(**/vault.enc.json)'))
      assert.ok(blocklist.claudeDenyRules.includes('Read(**/super-agent.sqlite*)'))

      const noNetProfile = buildSeatbeltProfile({ cwd: workspace, homeDir: fakeHome, readOnly: true, allowNetwork: false })
      assert.equal(/^\(allow mach-lookup\)$/m.test(noNetProfile), false)
      assert.match(noNetProfile, /\(allow mach-lookup \(global-name "com\.apple\.system\.logger"\)/)
      assert.match(noNetProfile, /\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\)\)/)
      assert.match(noNetProfile, /\(deny mach-lookup \(global-name-regex #"\^com\\\.apple\\\.pasteboard"\)\)/)
      assert.match(noNetProfile, /\(deny mach-lookup \(global-name-regex #"\^com\\\.apple\\\.accessibility"\)\)/)
      assert.equal(noNetProfile.includes('com.apple.mDNSResponder'), false)
      assert.ok(noNetProfile.includes('vault\\.master\\.key'))

      const netProfile = buildSeatbeltProfile({ cwd: workspace, homeDir: fakeHome, readOnly: true, allowNetwork: true })
      assert.ok(netProfile.includes('com.apple.mDNSResponder'))
      assert.ok(netProfile.includes('com.apple.dnssd.service'))
      assert.match(netProfile, /\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\)\)/)

      const syntaxNoNet = spawnSync('/usr/bin/sandbox-exec', ['-p', noNetProfile, '/usr/bin/true'], { encoding: 'utf8' })
      assert.notEqual(syntaxNoNet.status, 65, `Invalid SBPL syntax: ${syntaxNoNet.stderr}`)
      const syntaxNet = spawnSync('/usr/bin/sandbox-exec', ['-p', netProfile, '/usr/bin/true'], { encoding: 'utf8' })
      assert.notEqual(syntaxNet.status, 65, `Invalid SBPL syntax: ${syntaxNet.stderr}`)

      if (!NESTED_SEATBELT) {
        for (const blockedPath of [
          join(workspace, 'vault.master.key'),
          join(mecDir, 'vault.master.key'),
          join(mecDir, 'vault.enc.json'),
          join(mecDir, 'super-agent.sqlite-wal'),
        ]) {
          const res = spawnSync('/usr/bin/sandbox-exec', ['-p', noNetProfile, '/bin/cat', blockedPath], { encoding: 'utf8' })
          assert.notEqual(res.status, 0, `Expected Seatbelt deny for ${blockedPath}`)
          assert.equal(res.stdout, '')
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('removes allowNetwork from coding run_in_sandbox tool schema and forces allowNetwork=false', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'm1-coding-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    let observedProfile = ''
    const tools = createCodingTools({
      defaultWorkspaceRoot: tmp,
      allowedWorkspaceRoots: [tmp],
      binaryResolver: (bin) => (bin === '/usr/bin/sandbox-exec' || bin === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (_cmd, args) => {
        const pIdx = args.indexOf('-p')
        const fIdx = args.indexOf('-f')
        observedProfile = pIdx >= 0 ? (args[pIdx + 1] ?? '') : fIdx >= 0 && args[fIdx + 1] ? readFileSync(args[fIdx + 1]!, 'utf8') : ''
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    })
    const sandboxTool = tools.find((x) => x.name === 'run_in_sandbox')!
    const parsedReject = sandboxTool.inputSchema.safeParse({
      command: 'echo',
      args: ['hi'],
      allowNetwork: true,
    })
    assert.equal(parsedReject.success, false)

    await sandboxTool.execute({ command: 'echo', args: ['hi'] }, { runId: 'r1', owner: 'owner' } as never)
    if (process.platform === 'darwin') {
      assert.match(observedProfile, /\(deny network\*\)/)
      assert.equal(observedProfile.includes('(allow network*)'), false)
    }

    let directProfile = ''
    await runInSandbox(tmp, {
      command: 'echo',
      args: ['ok'],
      binaryResolver: (bin) => (bin === '/usr/bin/sandbox-exec' || bin === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (_cmd, args) => {
        const pIdx = args.indexOf('-p')
        const fIdx = args.indexOf('-f')
        directProfile = pIdx >= 0 ? (args[pIdx + 1] ?? '') : fIdx >= 0 && args[fIdx + 1] ? readFileSync(args[fIdx + 1]!, 'utf8') : ''
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    })
    if (process.platform === 'darwin') {
      assert.match(directProfile, /\(deny network\*\)/)
    }
  })

  it('enforces UnifiedToolPlane.invoke() sandboxRequirement, mints egressSessionToken, and routes toMcpTools() through invoke()', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm1-utp-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const policyGate = new UnifiedPolicyGate(store.rawDb)
    const hookBus = new HookBus()
    let beforeHookCount = 0
    hookBus.register({
      id: 'm1-audit-hook',
      event: 'beforeToolCall',
      kind: 'in_process',
      handler: (payload) => {
        beforeHookCount += 1
        return { decision: 'allow', args: payload.args }
      },
    })

    const plane = new UnifiedToolPlane()
    let seenToken: string | undefined
    plane.register({
      name: 'rw_sandbox_tool',
      description: 'Needs seatbelt_rw',
      inputSchema: z.object({ msg: z.string() }).strict(),
      readOnly: false,
      source: 'core',
      category: 'local_write',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'seatbelt_rw',
      requiresNetwork: true,
      allowedDomains: ['api.example.com'],
      execute: (input, ctx) => {
        seenToken = ctx.egressSessionToken
        return { ok: true, msg: input.msg, token: ctx.egressSessionToken }
      },
    })
    plane.register({
      name: 'self_sandbox_tool',
      description: 'Self sandboxed tool',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'seatbelt_ro',
      selfSandboxed: true,
      execute: () => ({ selfOk: true }),
    })

    // 1. Fails closed without ctx.sandboxed
    await assert.rejects(
      () => plane.invoke('rw_sandbox_tool', { msg: 'blocked' }, { runId: 'r1', owner: 'owner' }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === ('sandbox_required' as string),
    )

    // 2. Fails closed when caller sandboxRequirement < tool sandboxRequirement
    await assert.rejects(
      () =>
        plane.invoke('rw_sandbox_tool', { msg: 'underprivileged' }, {
          runId: 'r1',
          owner: 'owner',
          sandboxed: true,
          sandboxRequirement: 'seatbelt_ro',
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === ('sandbox_required' as string),
    )

    // 3. Succeeds when selfSandboxed === true without caller ctx.sandboxed
    const selfOut = await plane.invoke('self_sandbox_tool', {}, { runId: 'r1', owner: 'owner' })
    assert.deepEqual(selfOut, { selfOk: true })

    // 4. Succeeds with sufficient sandbox posture & mints egressSessionToken (ttlMs 120_000)
    const mintCalls: Array<{ toolName: string; allowedDomains?: readonly string[]; ttlMs?: number }> = []
    const okOut = await plane.invoke('rw_sandbox_tool', { msg: 'allowed' }, {
      runId: 'r1',
      owner: 'owner',
      sessionId: 'sess_1',
      sandboxed: true,
      sandboxRequirement: 'seatbelt_rw',
      egressBroker: {
        mintSessionToken(opts) {
          mintCalls.push({ toolName: opts.toolName, allowedDomains: opts.allowedDomains, ttlMs: opts.ttlMs })
          return 'minted_tok_120s'
        },
      },
    }) as { ok: boolean; msg: string; token: string }
    assert.equal(okOut.ok, true)
    assert.equal(seenToken, 'minted_tok_120s')
    assert.deepEqual(mintCalls, [{ toolName: 'rw_sandbox_tool', allowedDomains: ['api.example.com'], ttlMs: 120_000 }])

    // 5. toMcpTools() delegates through invoke() -> enforces policyGate, hookBus, sandboxRequirement
    plane.seedPolicyGate(policyGate, 'owner')
    policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'rw_sandbox_tool', effect: 'deny' })
    const mcpTools = plane.toMcpTools({ tools: ['rw_sandbox_tool', 'self_sandbox_tool'] })
    const mcpRw = mcpTools.find((m) => m.name === 'rw_sandbox_tool')!
    const mcpSelf = mcpTools.find((m) => m.name === 'self_sandbox_tool')!

    // Blocked by sandbox_required when unsandboxed via MCP shape
    await assert.rejects(
      async () => mcpRw.execute({ msg: 'mcp' }, { owner: 'owner', runId: 'r2', policyGate, hookBus } as never),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === ('sandbox_required' as string),
    )
    // Blocked by policyGate when sandboxed via MCP shape
    await assert.rejects(
      async () =>
        mcpRw.execute({ msg: 'mcp' }, {
          owner: 'owner',
          runId: 'r2',
          sandboxed: true,
          sandboxRequirement: 'seatbelt_rw',
          policyGate,
          hookBus,
        } as never),
      (err: unknown) =>
        err instanceof Error && err.name === 'ToolPolicyBlockedError' && (err as { code?: string }).code === 'policy_denied',
    )
    // HookBus fires when executing allowed MCP-projected tool
    const beforeCount = beforeHookCount
    await mcpSelf.execute({}, { owner: 'owner', runId: 'r2', policyGate, hookBus } as never)
    assert.equal(beforeHookCount, beforeCount + 1)
  })
})
