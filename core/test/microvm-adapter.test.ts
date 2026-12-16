import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  deskResponse,
  harnessRunsResponse,
  harnessStopRunResponse,
  memoryDreamDiffResponse,
  memoryDreamRevertResponse,
  memoryPauseResponse,
} from '../api-schemas.ts'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../engine.ts'
import {
  createSensitivityPolicy,
  createSuperAgentDaemon,
  loadCoreMainConfig,
} from '../main.ts'
import type { ChatModelPort } from '../model/local-gateway.ts'
import { formatRef } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { type RuntimeEvent } from '../runtime/adapter.ts'
import {
  MicroVmRuntimeAdapter,
  resolvePreferredSandboxFallback,
} from '../runtime/microvm-adapter.ts'
import {
  buildRakazoNftEgressRuleset,
  isEgressTargetAllowed,
} from '../runtime/nft-rules.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { loopbackClient } from './loopback.ts'

async function collectEvents(
  iter: AsyncIterable<RuntimeEvent>,
  stopWhen: (ev: RuntimeEvent, all: RuntimeEvent[]) => boolean,
  timeoutMs = 5_000,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  const iterator = iter[Symbol.asyncIterator]()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const res = await Promise.race([
      iterator.next(),
      new Promise<null>(resolve => {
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

const TEST_ISOLATED_DOMAIN_EXCLUSIONS = [
  'open.feishu.cn',
  '*.feishu.cn',
  '*.larksuite.com',
  '*.larkoffice.com',
  '*.bytedance.net',
] as const

describe('Rakazo nftables Egress Rules & Optional MicroVM Adapter (C1/R9)', () => {
  it('generates legacy Apache-2.0 nftables rules blocking RFC1918, metadata, and caller-configured isolated domains', () => {
    const spec = buildRakazoNftEgressRuleset({
      allowedCidrsV4: ['1.1.1.1/32', '8.8.8.0/24'],
      allowedCidrsV6: ['2606:4700:4700::1111/128'],
      allowedDnsServersV4: ['1.1.1.1/32'],
      allowedDomains: ['api.github.com'],
      isolatedDomainExclusions: TEST_ISOLATED_DOMAIN_EXCLUSIONS,
    })

    assert.match(spec.rulesetText, /Apache-2\.0/)
    assert.match(spec.rulesetText, /table inet supamec_egress\nflush table inet supamec_egress\ntable inet supamec_egress \{/)
    assert.match(spec.rulesetText, /policy drop;/)
    assert.match(spec.rulesetText, /oifname != "lo" ip daddr 127\.0\.0\.0\/8 drop/)
    assert.match(spec.rulesetText, /oifname "lo" accept/)
    assert.match(spec.rulesetText, /ip daddr 10\.0\.0\.0\/8 drop/)
    assert.match(spec.rulesetText, /ip daddr 172\.16\.0\.0\/12 drop/)
    assert.match(spec.rulesetText, /ip daddr 192\.168\.0\.0\/16 drop/)
    assert.match(spec.rulesetText, /ip daddr 169\.254\.169\.254\/32 drop/)
    assert.match(spec.rulesetText, /ip daddr 169\.254\.0\.0\/16 drop/)
    assert.match(spec.rulesetText, /ip6 daddr fc00::\/7 drop/)
    assert.match(spec.rulesetText, /ip6 daddr fe80::\/10 drop/)
    assert.match(spec.rulesetText, /ip daddr 1\.1\.1\.1\/32 tcp dport \{ 80, 443 \} accept/)
    assert.match(spec.rulesetText, /ip daddr 1\.1\.1\.1\/32 udp dport 53 accept/)

    assert.equal(isEgressTargetAllowed(spec, '169.254.169.254'), false)
    assert.equal(isEgressTargetAllowed(spec, '10.0.0.5'), false)
    assert.equal(isEgressTargetAllowed(spec, '172.16.1.10'), false)
    assert.equal(isEgressTargetAllowed(spec, '192.168.1.1'), false)
    assert.equal(isEgressTargetAllowed(spec, 'fe80::1'), false)
    assert.equal(isEgressTargetAllowed(spec, 'open.feishu.cn'), false)
    assert.equal(isEgressTargetAllowed(spec, 'msg.feishu.cn'), false)
    assert.equal(isEgressTargetAllowed(spec, 'tenant.larksuite.com'), false)
    assert.equal(isEgressTargetAllowed(spec, 'internal.bytedance.net'), false)
    assert.equal(isEgressTargetAllowed(spec, '1.1.1.1'), true)
    assert.equal(isEgressTargetAllowed(spec, '8.8.8.8'), true)
    assert.equal(isEgressTargetAllowed(spec, 'api.github.com'), true)

    assert.throws(
      () => buildRakazoNftEgressRuleset({ allowedCidrsV4: ['169.254.169.254/32'] }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    assert.throws(
      () => buildRakazoNftEgressRuleset({ allowedCidrsV4: ['10.20.0.0/16'] }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    assert.throws(
      () => buildRakazoNftEgressRuleset({
        allowedDomains: ['open.feishu.cn'],
        isolatedDomainExclusions: TEST_ISOLATED_DOMAIN_EXCLUSIONS,
      }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    // Proper IPv6 CIDR mask handling (uncompressed ::1, IPv4-mapped hex, broader fc00::/6, /32 prefix containment)
    assert.throws(
      () => buildRakazoNftEgressRuleset({ allowedCidrsV6: ['0:0:0:0:0:0:0:1/128'] }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    assert.throws(
      () => buildRakazoNftEgressRuleset({ allowedCidrsV6: ['::ffff:0a00:0001/128'] }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    assert.throws(
      () => buildRakazoNftEgressRuleset({ allowedCidrsV6: ['fc00::/6'] }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    const v6PrefixSpec = buildRakazoNftEgressRuleset({
      allowedCidrsV6: ['2606:4700::/32'],
      allowedDomains: ['api.github.com'],
      isolatedDomainExclusions: TEST_ISOLATED_DOMAIN_EXCLUSIONS,
      resolvedDomainIps: {
        'api.github.com': ['140.82.112.6'],
        'open.feishu.cn': ['203.0.113.99'],
      },
    })
    assert.equal(isEgressTargetAllowed(v6PrefixSpec, '2606:4700:4700::1111'), true)
    assert.equal(isEgressTargetAllowed(v6PrefixSpec, '2606:4701::1'), false)
    assert.equal(isEgressTargetAllowed(v6PrefixSpec, '0:0:0:0:0:0:0:1'), true)
    assert.equal(isEgressTargetAllowed(v6PrefixSpec, '::ffff:0a00:0001'), false)
    assert.match(v6PrefixSpec.rulesetText, /ip daddr 140\.82\.112\.6\/32 tcp dport \{ 80, 443 \} accept/)
    assert.match(v6PrefixSpec.rulesetText, /ip daddr 203\.0\.113\.99\/32 drop/)
  })

  it('degrades gracefully when container CLI is absent and fails closed on direct microvm start', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'c1-microvm-absent-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const absentResolver = (bin: string): string | null => {
      if (bin === 'container') return null
      if (bin === '/usr/bin/sandbox-exec' || bin === 'sandbox-exec') return '/usr/bin/sandbox-exec'
      if (bin === 'srt') return '/usr/local/bin/srt'
      return null
    }

    const adapter = new MicroVmRuntimeAdapter({ binaryResolver: absentResolver })
    assert.equal(adapter.id, 'microvm')

    const probe = await adapter.probe({ cwd: dir })
    assert.deepEqual(probe, {
      available: false,
      missingDependencies: ['@earendil-works/gondolin', 'gondolin', 'container'],
      canaryPassed: false,
      canaryDetail:
        'Neither @earendil-works/gondolin nor Apple container CLI is installed; degrade to tiered host sandbox',
      supportedTiers: [],
    })

    const codexFallback = resolvePreferredSandboxFallback({
      runtimeId: 'codex',
      preferredTier: 'microvm',
      readOnly: false,
      binaryResolver: absentResolver,
    })
    assert.equal(codexFallback.tier, 'seatbelt_rw')
    assert.equal(codexFallback.degraded, true)
    assert.equal(codexFallback.available, true)

    const claudeRoFallback = resolvePreferredSandboxFallback({
      runtimeId: 'claude',
      preferredTier: 'microvm',
      readOnly: true,
      binaryResolver: absentResolver,
    })
    assert.equal(claudeRoFallback.tier, 'seatbelt_ro')
    assert.equal(claudeRoFallback.degraded, true)

    const ptyFallback = resolvePreferredSandboxFallback({
      runtimeId: 'pty',
      preferredTier: 'microvm',
      binaryResolver: absentResolver,
    })
    assert.equal(ptyFallback.tier, 'srt')
    assert.equal(ptyFallback.degraded, true)
    assert.equal(ptyFallback.available, true)

    await assert.rejects(
      () =>
        adapter.start({
          sessionId: 'sess_absent',
          runId: 'run_absent',
          cwd: dir,
          prompt: 'hello',
          sandboxTier: 'microvm',
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'missing_dependency',
    )
  })

  it('runs full microVM lifecycle with mock container CLI, nft policy mount, and private-brain rejection', async t => {
    const tmp = mkdtempSync(join(tmpdir(), 'c1-microvm-mock-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const binDir = join(tmp, 'bin')
    const homeDir = join(tmp, 'home')
    const workDir = join(tmp, 'workspace')
    const workBrainDir = join(homeDir, '.supamec', 'brains', 'work-brain')
    const privateBrainDir = join(homeDir, '.supamec', 'brains', 'private-brain')
    const invocationLog = join(tmp, 'container-invocations.log')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(workBrainDir, { recursive: true })
    mkdirSync(privateBrainDir, { recursive: true })

    const mockContainerPath = join(binDir, 'container')
    writeFileSync(
      mockContainerPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') {
  console.log('container version 0.2.0-mock');
  process.exit(0);
}
if (args[0] === 'stop' || args[0] === 'rm') {
  process.exit(0);
}
if (args[0] === 'run') {
  if (args.includes('/bin/cat')) {
    const catIdx = args.indexOf('/bin/cat');
    const target = args[catIdx + 1] || '';
    const mounts = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--volume' && typeof args[i + 1] === 'string') {
        mounts.push(args[i + 1].split(':')[0]);
      }
    }
    const mounted = mounts.some((m) => target === m || target.startsWith(m + '/'));
    if (!mounted) {
      console.error('cat: ' + target + ': Permission denied');
      process.exit(1);
    }
    process.stdout.write(fs.readFileSync(target, 'utf8'));
    process.exit(0);
  }
  let nftPolicy = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--volume' && typeof args[i + 1] === 'string' && args[i + 1].includes('egress.nft')) {
      const hostPath = args[i + 1].split(':')[0];
      nftPolicy = fs.readFileSync(hostPath, 'utf8');
    }
  }
  console.log('BOOT_NFT_DROP=' + nftPolicy.includes('policy drop;'));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    for (const line of chunk.split(/\\r?\\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      console.log('ECHO:' + trimmed);
      if (trimmed.includes('finish')) {
        process.exit(0);
      }
    }
  });
  return;
}
process.exit(2);
`,
      'utf8',
    )
    chmodSync(mockContainerPath, 0o755)

    const adapter = new MicroVmRuntimeAdapter({
      binaryResolver: (bin: string) => (bin === 'container' ? mockContainerPath : null),
    })

    const probe = await adapter.probe({ cwd: workDir, homeDir, workBrainDir })
    assert.equal(probe.available, true)
    assert.equal(probe.version, 'container version 0.2.0-mock')
    assert.equal(probe.canaryPassed, true)
    assert.deepEqual(probe.supportedTiers, ['microvm'])

    // Reject L4 sensitivity and private-brain mounts fail-closed
    await assert.rejects(
      () =>
        adapter.start({
          sessionId: 'sess_l4',
          runId: 'run_1',
          cwd: workDir,
          homeDir,
          sandboxTier: 'microvm',
          maxSensitivity: 'l4',
          prompt: 'hi',
          skipCanary: true,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )
    await assert.rejects(
      () =>
        adapter.start({
          sessionId: 'sess_priv',
          runId: 'run_1',
          cwd: workDir,
          homeDir,
          workBrainDir: privateBrainDir,
          sandboxTier: 'microvm',
          prompt: 'hi',
          skipCanary: true,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    const udsProxySock = join(tmp, 'egress-proxy.sock')
    writeFileSync(udsProxySock, '', 'utf8')

    const handle = await adapter.start({
      sessionId: 'sess_vm_1',
      runId: 'run_vm_1',
      cwd: workDir,
      homeDir,
      workBrainDir,
      udsProxySocketPath: udsProxySock,
      cpus: 4,
      memoryMb: 4096,
      sandboxTier: 'microvm',
      prompt: 'initial-task',
      baseEnv: {
        ...process.env,
        FEISHU_SECRET: 'must-be-stripped',
      },
    })

    const eventsPromise = collectEvents(
      adapter.events(handle),
      ev => ev.type === 'exited',
      5_000,
    )

    // Wait briefly for initial echo, then steer to completion
    await new Promise(r => setTimeout(r, 150))
    await adapter.steer(handle, { message: 'finish now', action: 'conclude_now' })

    const events = await eventsPromise
    assert.ok(events.some(e => e.type === 'started'))
    assert.ok(events.some(e => e.type === 'steered'))
    assert.ok(events.some(e => e.type === 'completed'))
    assert.ok(events.some(e => e.type === 'exited' && e.exitCode === 0))

    const outputText = events
      .filter((e): e is Extract<RuntimeEvent, { type: 'delta' }> => e.type === 'delta')
      .map(e => e.text)
      .join('')
    assert.match(outputText, /ECHO:initial-task/)
    assert.match(outputText, /ECHO:\[CONCLUDE NOW\] finish now/)

    const logLines = readFileSync(invocationLog, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as string[])
    const runInvocation = logLines.find(args => args[0] === 'run' && !args.includes('/bin/cat'))
    assert.ok(runInvocation)
    const joinedArgs = runInvocation.join(' ')
    assert.ok(joinedArgs.includes('--network none'))
    assert.ok(joinedArgs.includes('--cpus 4'))
    assert.ok(joinedArgs.includes('--memory 4096m'))
    assert.ok(joinedArgs.includes('--vsock'))
    assert.ok(joinedArgs.includes('SUPAMEC_EGRESS_VSOCK_PORT='))
    assert.ok(joinedArgs.includes('HTTP_PROXY=http://127.0.0.1:'))
    assert.ok(joinedArgs.includes('HTTPS_PROXY=http://127.0.0.1:'))
    assert.equal(joinedArgs.includes(`${udsProxySock}:/run/supamec/egress.sock`), false)
    assert.ok(joinedArgs.includes(`${workDir}:${workDir}:rw`))
    assert.ok(joinedArgs.includes(`${workBrainDir}:${workBrainDir}:ro`))
    assert.ok(!joinedArgs.includes('private-brain'))

    await adapter.dispose(handle)
  })

  it('supports primary @earendil-works/gondolin MicroVM provider with httpHooks & programmable VFS', async t => {
    const tmp = mkdtempSync(join(tmpdir(), 'r9-gondolin-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const workDir = join(tmp, 'workspace')
    const homeDir = join(tmp, 'home')
    const workBrainDir = join(homeDir, '.supamec', 'brains', 'work-brain')
    const privateBrainDir = join(homeDir, '.supamec', 'brains', 'private-brain')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(workBrainDir, { recursive: true })
    mkdirSync(privateBrainDir, { recursive: true })
    writeFileSync(join(workDir, 'app.ts'), 'export const ok = true;\n', 'utf8')
    writeFileSync(join(workBrainDir, 'note.md'), 'work note', 'utf8')
    writeFileSync(join(privateBrainDir, 'secret.md'), 'top secret', 'utf8')

    const broker = new EgressBroker({
      socketPath: join(tmp, 'broker.sock'),
      allowedDomains: ['api.openai.com'],
      isolatedDomainExclusions: TEST_ISOLATED_DOMAIN_EXCLUSIONS,
      requireSessionToken: false,
      checkDnsPrivateIp: false,
    })

    const capturedConfigs: Array<{
      vfsMounts: Array<{ guestPath: string; hostPath: string; readOnly: boolean }>
      allowedOpenAi?: boolean
      blockedFeishu?: boolean
    }> = []

    const adapter = new MicroVmRuntimeAdapter({
      provider: 'gondolin',
      egressBroker: broker,
      gondolinVmFactory: async (config) => {
        const isBootCanary = config.sessionId === 'canary'
        if (!isBootCanary) {
          const allowedOpenAi = await config.httpHooks.isAllowed?.('https://api.openai.com/v1/responses')
          const blockedFeishu = await config.httpHooks.isAllowed?.('https://open.feishu.cn/open-apis/x')
          capturedConfigs.push({
            vfsMounts: [...config.vfsMounts],
            allowedOpenAi,
            blockedFeishu,
          })
        }
        return {
          id: 'gondolin_vm_1',
          async close() {},
          exec(cmd, args) {
            const stdoutListeners: Array<(chunk: Buffer | string) => void> = []
            const stderrListeners: Array<(chunk: Buffer | string) => void> = []
            const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
            const errorListeners: Array<(err: Error) => void> = []
            if (cmd === '/bin/cat') {
              queueMicrotask(() => {
                const target = args[args.length - 1] ?? ''
                const isMounted = config.vfsMounts.some(
                  (m) => target === m.hostPath || target.startsWith(`${m.hostPath}/`),
                )
                if (!isMounted) {
                  for (const fn of stderrListeners) fn('Operation not permitted\n')
                  for (const fn of exitListeners) fn(1, null)
                } else {
                  for (const fn of stdoutListeners) fn(readFileSync(target, 'utf8'))
                  for (const fn of exitListeners) fn(0, null)
                }
              })
            } else {
              queueMicrotask(() => {
                for (const fn of stdoutListeners) fn('GONDOLIN_BOOT_OK\n')
              })
            }
            return {
              pid: 424242,
              writeStdin(data: string) {
                for (const fn of stdoutListeners) fn(`GUEST_STDIN:${data.trim()}\n`)
                if (data.includes('finish')) {
                  queueMicrotask(() => {
                    for (const fn of exitListeners) fn(0, null)
                  })
                }
              },
              endStdin() {},
              sendSignal() {},
              kill() {
                for (const fn of exitListeners) fn(0, 'SIGTERM')
              },
              onStdout(fn) { stdoutListeners.push(fn) },
              onStderr(fn) { stderrListeners.push(fn) },
              onExit(fn) { exitListeners.push(fn) },
              onError(fn) { errorListeners.push(fn) },
            }
          },
        }
      },
    })

    const probe = await adapter.probe({ cwd: workDir, homeDir, workBrainDir })
    assert.equal(probe.available, true)
    assert.equal(probe.canaryPassed, true)
    assert.equal(probe.version, 'gondolin')

    await assert.rejects(
      () =>
        adapter.start({
          sessionId: 'sess_gondolin_priv',
          runId: 'run_priv',
          cwd: workDir,
          homeDir,
          workBrainDir: privateBrainDir,
          sandboxTier: 'microvm',
          prompt: 'hi',
          skipCanary: true,
        }),
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    const handle = await adapter.start({
      sessionId: 'sess_gondolin_1',
      runId: 'run_1',
      cwd: workDir,
      homeDir,
      workBrainDir,
      sandboxTier: 'microvm',
      prompt: 'hello gondolin',
    })
    assert.equal(handle.appliedSandboxTier, 'microvm')
    assert.equal(handle.appliedEvidence, 'gondolin_microvm_httphooks_vfs')

    const eventsPromise = collectEvents(adapter.events(handle), (ev) => ev.type === 'exited', 5_000)
    await adapter.steer(handle, { message: 'finish', action: 'conclude_now' })
    const events = await eventsPromise

    assert.ok(events.some((e) => e.type === 'started'))
    assert.ok(events.some((e) => e.type === 'completed'))
    assert.ok(events.some((e) => e.type === 'exited' && e.exitCode === 0))
    assert.equal(capturedConfigs.length, 1)
    assert.equal(capturedConfigs[0]!.allowedOpenAi, true)
    assert.equal(capturedConfigs[0]!.blockedFeishu, false)
    assert.equal(capturedConfigs[0]!.vfsMounts.find((m) => m.hostPath === workDir)?.readOnly, false)
    assert.equal(capturedConfigs[0]!.vfsMounts.find((m) => m.hostPath === workBrainDir)?.readOnly, true)
    assert.equal(
      capturedConfigs[0]!.vfsMounts.some((m) => m.hostPath.includes('private-brain')),
      false,
    )

    await adapter.dispose(handle)
  })

  it('rejects false-positive canary exits (127/125/null) and enforces timeoutMs in MicroVmRuntimeAdapter', async t => {
    const tmp = mkdtempSync(join(tmpdir(), 'c1-microvm-hard-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    for (const badNeg of [
      { exitCode: 127, stdout: '', stderr: 'container: command not found' },
      { exitCode: 125, stdout: '', stderr: 'container runtime error' },
      { exitCode: null, stdout: '', stderr: 'probe timed out' },
      { exitCode: 1, stdout: '', stderr: 'unrecognized failure' },
    ]) {
      const badAdapter = new MicroVmRuntimeAdapter({
        binaryResolver: (bin) => (bin === 'container' ? '/mock/container' : null),
        probeRunner: async (_cmd, args) => {
          if (args[0] === '--version') return { exitCode: 0, stdout: '0.2.0', stderr: '' }
          return badNeg
        },
      })
      const probe = await badAdapter.probe({ cwd: tmp })
      assert.equal(probe.canaryPassed, false, `Expected rejection for ${JSON.stringify(badNeg)}`)
    }

    // Timeout enforcement test using mock container script that hangs
    const hungScript = join(tmp, 'hung-container.mjs')
    writeFileSync(
      hungScript,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.2.0'); process.exit(0); }
if (args[0] === 'stop' || args[0] === 'rm') { process.exit(0); }
setInterval(() => {}, 10000);
`,
      'utf8',
    )
    chmodSync(hungScript, 0o755)
    const adapter = new MicroVmRuntimeAdapter({
      binaryResolver: (bin) => (bin === 'container' ? hungScript : null),
    })
    const handle = await adapter.start({
      sessionId: 'sess_vm_timeout',
      runId: 'run_vm_t',
      cwd: tmp,
      sandboxTier: 'microvm',
      prompt: 'hang',
      skipCanary: true,
      timeoutMs: 120,
    })
    const events = await collectEvents(adapter.events(handle), ev => ev.type === 'exited', 4_000)
    assert.ok(events.some(e => e.type === 'error' && e.code === 'timeout'))
    assert.ok(events.some(e => e.type === 'aborted' && e.reason.startsWith('timeout:')))
    await adapter.dispose(handle)
  })
})

describe('Core Wiring & /api/harness/* + /api/memory/* HTTP Endpoints (C1)', () => {
  it('wires RuntimeRegistry, HarnessEngine, DualBrainKB, DreamEngine into createEngine & serves HTTP routes', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'c1-http-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-05T08:00:00.000Z')
    const token = 'c1-http-secret-token'
    const brainsDir = join(dir, 'brains')

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath: join(dir, 'super-agent.sqlite'),
      apiPort: 0,
      knowledge: {
        baseDir: brainsDir,
        regressionDir: join(dir, 'regressions'),
      },
      personalAccess: { owner: 'owner', token, canView: () => true },
      personalWorker: {
        owner: 'owner',
        policy: {
          knowledgeEnabled: true,
          settings: () => ({ version: 'v2', privateEnabled: true }),
          canRead: () => true,
          readSource: async () => null,
        },
      },
    })

    const url = await engine.start()
    t.after(() => engine.stop())

    // Verify RuntimeRegistry registers all 5 adapters cleanly
    const reg = engine.runtimeRegistry()
    assert.ok(reg)
    for (const id of ['acp', 'claude', 'codex', 'pty', 'microvm']) {
      assert.equal(reg.has(id), true, `missing runtime adapter ${id}`)
    }

    const headers = {
      'X-SupaMec-Token': token,
      'Content-Type': 'application/json',
    }

    // 1. /api/desk strictly exposes { pending_me, waiting_other, brief, suppressed_count }
    const deskRes = await request(`${url}/api/desk`, { headers: { 'X-SupaMec-Token': token } })
    assert.equal(deskRes.status, 200)
    const deskJson = await deskRes.json() as Record<string, unknown>
    assert.deepEqual(Object.keys(deskJson).sort(), ['brief', 'pending_me', 'suppressed_count', 'waiting_other'])
    deskResponse.parse(deskJson)
    assert.equal(JSON.stringify(deskJson).includes('L0'), false)
    assert.equal(JSON.stringify(deskJson).includes('L1'), false)
    assert.equal(JSON.stringify(deskJson).includes('L2'), false)
    assert.equal(JSON.stringify(deskJson).includes('L3'), false)

    // 2. POST /api/harness/specs
    const specRes = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        spec_id: 'spec_reviewer',
        name: 'Code Reviewer',
        role: 'reviewer',
        runtime_id: 'internal',
        model: 'aiden/pro-gpt-6',
        sandbox_tier: 'seatbelt_ro',
        max_sensitivity: 'normal',
        system_prompt: 'Review diffs carefully.',
        tools: ['read_board', 'post_board'],
      }),
    })
    assert.equal(specRes.status, 200)
    const specBody = await specRes.json() as { spec: { specId: string; name: string } }
    assert.equal(specBody.spec.specId, 'spec_reviewer')

    // 3. POST /api/harness/runs
    const runRes = await request(`${url}/api/harness/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Investigate auth timeout',
        goal: 'Check handler latency and propose patch',
        originStream: 'ref:feishu/demo/conversation/oc_1',
        originRef: 'ref:feishu/demo/message/m_1',
      }),
    })
    assert.equal(runRes.status, 200)
    const runBody = await runRes.json() as { run: { runId: string; state: string; outboxFrozen: boolean } }
    const runId = runBody.run.runId
    assert.equal(runBody.run.state, 'running')
    assert.equal(runBody.run.outboxFrozen, false)

    // 4. POST /api/harness/runs/:runId/agents (+ Add Agent from owner_ui)
    const addAgentRes = await request(`${url}/api/harness/runs/${encodeURIComponent(runId)}/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        spec_id: 'spec_reviewer',
        source: 'owner_ui',
        workspace_mode: 'inherit',
      }),
    })
    assert.equal(addAgentRes.status, 200)
    const addBody = await addAgentRes.json() as { session: { sessionId: string; model: string; role: string } }
    const sessionId = addBody.session.sessionId
    assert.equal(addBody.session.role, 'reviewer')

    // 5. GET /api/harness/runs
    const listRunsRes = await request(`${url}/api/harness/runs`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(listRunsRes.status, 200)
    const listRunsBody = harnessRunsResponse.parse(await listRunsRes.json())
    assert.equal(listRunsBody.runs.length, 1)
    assert.equal(listRunsBody.sessions.length, 1)
    assert.equal(listRunsBody.specs.length, 1)

    // 6. POST /api/harness/sessions/:sessionId/steer (both 'steer' and 'interrupt')
    const steerRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessionId)}/steer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: 'Focus on token refresh race condition',
        action: 'steer',
      }),
    })
    assert.equal(steerRes.status, 200)
    assert.equal((await steerRes.json() as { ok: boolean }).ok, true)

    const interruptRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessionId)}/steer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: 'Pause for owner check',
        action: 'interrupt',
      }),
    })
    assert.equal(interruptRes.status, 200)
    const interruptJson = await interruptRes.json() as {
      ok: boolean
      session: { state: string; summary: string }
    }
    assert.equal(interruptJson.ok, true)
    assert.equal(interruptJson.session.state, 'waiting')
    assert.equal(interruptJson.session.summary, 'Pause for owner check')

    // 7. POST /api/harness/sessions/:sessionId/model & Loophole 1 enforcement
    const switchOkRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'openai/gpt-5' }),
    })
    assert.equal(switchOkRes.status, 200)
    assert.equal((await switchOkRes.json() as { session: { model: string } }).session.model, 'openai/gpt-5')

    // Create an L4-tainted internal session and verify switching to an external model is blocked (Loophole 1)
    const l4Spawn = await engine.harness()!.spawn({
      runId,
      mode: 'single',
      source: 'owner_ui',
      runtimeId: 'internal',
      model: 'aiden/pro-gpt-6',
      maxSensitivity: 'l4',
      taintTags: ['l4'],
    })
    const l4SessionId = l4Spawn.sessions[0]!.sessionId
    const switchBlockedRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(l4SessionId)}/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'openai/gpt-5' }),
    })
    assert.equal(switchBlockedRes.status, 403)
    const blockedBody = await switchBlockedRes.json() as { code: string; loophole: string }
    assert.equal(blockedBody.code, 'taint_violation')
    assert.equal(blockedBody.loophole, 'L1')

    // 8. POST /api/harness/runs/:runId/stop (one-click Stop + outbox frozen, empty body supported)
    const stopRes = await request(`${url}/api/harness/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(stopRes.status, 200)
    const stopBody = harnessStopRunResponse.parse(await stopRes.json())
    assert.equal(stopBody.outbox_frozen, true)
    assert.equal((stopBody.run as { state: string }).state, 'stopped')

    // 9. /api/memory/status, /api/memory/pause, /api/memory/dream, diff, revert
    const memStatus0 = await request(`${url}/api/memory/status`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(memStatus0.status, 200)
    const status0Json = await memStatus0.json() as { paused: boolean; dream_runs: unknown[]; morning_brief: unknown }
    assert.equal(status0Json.paused, false)
    assert.deepEqual(status0Json.dream_runs, [])
    assert.equal(status0Json.morning_brief, null)

    const pauseRes = await request(`${url}/api/memory/pause`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ paused: true, reason: 'owner_focus' }),
    })
    assert.equal(pauseRes.status, 200)
    const pauseJson = memoryPauseResponse.parse(await pauseRes.json())
    assert.equal(pauseJson.paused, true)
    assert.equal(pauseJson.reason, 'owner_focus')

    // Dream skips while paused
    const pausedDreamRes = await request(`${url}/api/memory/dream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        trigger_kind: 'manual',
        pages: [{ slug: 'pages/release-check', compiledTruth: 'Verify staging first.' }],
      }),
    })
    assert.equal(pausedDreamRes.status, 200)
    const pausedDreamJson = await pausedDreamRes.json() as { skipped: boolean; reason: string }
    assert.equal(pausedDreamJson.skipped, true)
    assert.equal(pausedDreamJson.reason, 'memory_paused')

    // Unpause and run dream
    await request(`${url}/api/memory/pause`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ paused: false, reason: 'resume' }),
    })

    const dreamRes = await request(`${url}/api/memory/dream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        trigger_kind: 'nightly',
        pages: [
          {
            slug: 'pages/release-check',
            title: 'Release Check',
            compiledTruth: 'Always verify staging canary before production rollout.',
            timelineEntry: 'Consolidated from incident postmortem',
          },
        ],
      }),
    })
    assert.equal(dreamRes.status, 200)
    const dreamJson = await dreamRes.json() as {
      skipped: boolean
      dream_run: { dreamId: string; status: string; pagesUpdated: number }
    }
    assert.equal(dreamJson.skipped, false)
    assert.equal(dreamJson.dream_run.status, 'committed')
    assert.equal(dreamJson.dream_run.pagesUpdated, 1)
    const dreamId = dreamJson.dream_run.dreamId

    // Diff endpoint
    const diffRes = await request(`${url}/api/memory/dream/${encodeURIComponent(dreamId)}/diff`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(diffRes.status, 200)
    const diffJson = memoryDreamDiffResponse.parse(await diffRes.json())
    assert.equal(diffJson.dream_id, dreamId)
    assert.ok(diffJson.files_changed.includes('pages/release-check.md'))
    assert.match(diffJson.diff, /Always verify staging canary/)

    // Morning brief populated on /api/memory/status
    const memStatus1 = await request(`${url}/api/memory/status`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(memStatus1.status, 200)
    const status1Json = await memStatus1.json() as {
      morning_brief: { dream_id: string; pages_updated: number; summary: string } | null
    }
    assert.ok(status1Json.morning_brief)
    assert.equal(status1Json.morning_brief.dream_id, dreamId)
    assert.match(status1Json.morning_brief.summary, /昨晚自动更新了 1 页/)

    // Revert endpoint (empty body supported)
    const revertRes = await request(`${url}/api/memory/dream/${encodeURIComponent(dreamId)}/revert`, {
      method: 'POST',
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(revertRes.status, 200)
    const revertJson = memoryDreamRevertResponse.parse(await revertRes.json())
    assert.equal(revertJson.dream_id, dreamId)
    assert.equal(revertJson.status, 'manual_reverted')
    assert.equal(existsSync(revertJson.regression_sample_path), true)
    const regSample = JSON.parse(readFileSync(revertJson.regression_sample_path, 'utf8')) as {
      dreamId: string
      expectedBehavior: string
    }
    assert.equal(regSample.dreamId, dreamId)
    assert.equal(regSample.expectedBehavior, 'must_not_reintroduce_reverted_consolidation')
  })

  it('preserves core/main.ts live defaults (port 8766, observeOnly false, ~/.supamec/v2/super-agent.sqlite) and wires harness/KB', async t => {
    const defaults = loadCoreMainConfig(join(tmpdir(), `nonexistent-${Date.now()}.json`))
    assert.equal(defaults.apiPort, 8766)
    assert.equal(defaults.observeOnly, false)

    const dir = mkdtempSync(join(tmpdir(), 'c1-main-daemon-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const daemon = createSuperAgentDaemon({
      config: {
        stateDir: dir,
        apiPort: 0,
        feishuCli: { enabled: false, profile: 'default', confirmedAliases: {} },
      },
      token: 'daemon-test-token-1234',
      hasGatewayToken: () => false,
    })

    assert.equal(daemon.config.observeOnly, false)
    assert.equal(daemon.dbPath, join(dir, 'super-agent.sqlite'))
    assert.equal(daemon.brainsDir, join(dir, 'brains'))

    const url = await daemon.start()
    t.after(() => daemon.stop())
    assert.ok(url.startsWith('http://127.0.0.1:'))
    assert.ok(daemon.harness())
    assert.ok(daemon.dualBrain())
    assert.ok(daemon.dreamEngine())
    assert.equal(daemon.runtimeRegistry()?.has('microvm'), true)
  })

  it('enforces fail-closed decision.evidenceRefs in canViewDecision even when defaultSensitivity is normal', () => {
    const l4Ref = 'ref:feishu/demo/message/l4_secret_msg'
    const normalRef = 'ref:feishu/demo/message/normal_msg'
    const policy = createSensitivityPolicy({
      owner: 'owner',
      gateway: { firstParty: true },
      knowledge: {
        allowedRoots: [],
        defaultSensitivity: 'normal',
        callerSensitivity: 'normal',
        streamSensitivity: {
          [l4Ref]: 'l4',
        },
      },
    })

    const baseDecision = {
      id: 1,
      watchId: 'watch_1',
      owner: 'owner',
      project: 'P1',
      generation: 1,
      choice: 'digest' as const,
      reason: 'test',
      at: 1000,
      asOf: 1000,
      nextCheckAt: null,
      policyVersion: 'v2',
      triggerRef: normalRef,
      knowledgeRefs: [],
    }
    const emptyEvidence = { claims: [], observation: null }

    assert.equal(
      policy.canViewDecision({ ...baseDecision, evidenceRefs: [l4Ref] }, emptyEvidence),
      false,
    )
    assert.equal(
      policy.canViewDecision({ ...baseDecision, evidenceRefs: [normalRef] }, emptyEvidence),
      true,
    )
  })

  it('wires dualBrain into POST /api/chief/ask so agent_dreamed KB citations downgrade auto-silent to default (Loophole 5)', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'c1-chief-kb-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-05T09:00:00.000Z')
    const token = 'c1-chief-kb-token'
    const dmTarget = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'oc_dm_chief_kb' })
    const peerRef = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer_a' })
    const nowMs = clock.now().getTime()

    let turn = 0
    const mockChiefModel: ChatModelPort = {
      model: 'Aiden/pro-gpt-6-astra',
      async turn() {
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{
              callId: 'tc_draft',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: dmTarget,
                targetKind: 'dm',
                text: 'Rollout plan follows dreamed deployment checklist.',
                sourceRef: 'kb:work:pages/rollout-checklist',
                audience: [peerRef],
                ownerHasSentToTarget: true,
              }),
            }],
            usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, totalTokens: 20 },
            model: 'Aiden/pro-gpt-6-astra',
            latencyMs: 1,
          }
        }
        return {
          text: 'Draft prepared with human confirmation required.',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, totalTokens: 20 },
          model: 'Aiden/pro-gpt-6-astra',
          latencyMs: 1,
        }
      },
    }

    const dbPath = join(dir, 'chief.sqlite')
    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath,
      apiPort: 0,
      knowledge: { baseDir: join(dir, 'brains') },
      personalAccess: { owner: 'owner', token, canView: () => true },
      personalWorker: {
        owner: 'owner',
        policy: {
          knowledgeEnabled: true,
          settings: () => ({ version: 'v2', privateEnabled: true }),
          canRead: () => true,
          readSource: async () => null,
        },
        outbound: {
          observeOnly: true,
          connector: {
            async write() { return { state: 'unsupported' } },
            async reconcile() { return { state: 'unknown' } },
          },
        },
        chief: {
          model: mockChiefModel,
          defaultProject: 'P1',
          streamSensitivity: () => 'normal',
        },
      },
    })

    const url = await engine.start()
    t.after(() => engine.stop())

    // Seed >=10/14d unmodified drafts so auto-silent would be eligible without Loophole 5
    const seedStore = new Store(dbPath)
    try {
      for (let i = 0; i < 10; i += 1) {
        seedStore.sendModes.recordPromotionEvent({
          owner: 'owner',
          contactRef: dmTarget,
          category: 'general',
          modified: false,
          at: nowMs - (i + 1) * 60_000,
        })
      }
      seedStore.sendModes.setPolicy({
        owner: 'owner',
        contactRef: dmTarget,
        category: 'general',
        initiative: 'proactive',
        sendMode: 'auto-silent',
        at: nowMs,
      })
    } finally {
      seedStore.close()
    }

    // Write an agent_dreamed page matching the ask question into work-brain
    await engine.dualBrain()!.writePage({
      brain: 'work',
      slug: 'pages/rollout-checklist',
      title: 'Rollout Checklist',
      compiledTruth: 'Always verify staging rollout checklist before production deploy.',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      nowMs,
    })

    const askRes = await request(`${url}/api/chief/ask`, {
      method: 'POST',
      headers: {
        'X-SupaMec-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        question: 'Prepare rollout checklist draft',
      }),
    })
    assert.equal(askRes.status, 200)
    const askJson = await askRes.json() as { draftKeys: string[] }
    assert.equal(askJson.draftKeys.length, 1)

    const verifyStore = new Store(dbPath)
    try {
      const intent = verifyStore.outbound.getIntent('owner', askJson.draftKeys[0]!)
      assert.ok(intent)
      // Loophole 5: agent_dreamed KB citation resolved via deps.dualBrain MUST attach memoryTrustTags and force default
      assert.deepEqual(intent.memoryTrustTags, ['agent_dreamed'])
      assert.equal(intent.sendMode, 'default')
    } finally {
      verifyStore.close()
    }
  })
})
