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
} from '../api/schemas.ts'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../main.ts'
import {
  createSensitivityPolicy,
  createSuperAgentDaemon,
  loadCoreMainConfig,
} from '../main.ts'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import { formatRef } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { HeadlessFileVault } from '../security/vault.ts'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { type ChildProcess } from 'node:child_process'
import { type RuntimeEvent } from '../runtime/adapter.ts'
import {
  MicroVmRuntimeAdapter,
  resolvePreferredSandboxFallback,
  type AppleContainerCliTransport,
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
  '*.internal.example',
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
    assert.match(spec.rulesetText, /table inet mec_egress\nflush table inet mec_egress\ntable inet mec_egress \{/)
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
    assert.equal(isEgressTargetAllowed(spec, 'internal.internal.example'), false)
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
    assert.equal(probe.available, false)
    assert.equal(probe.canaryPassed, false)
    assert.deepEqual(probe.supportedTiers, [])
    assert.deepEqual(probe.missingDependencies, ['container'])
    assert.match(probe.canaryDetail ?? '', /fail-closed/i)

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
      (err: unknown) => err instanceof RuntimeSandboxError && err.code === ('microvm_unavailable' as string),
    )
  })

  it('runs full microVM lifecycle with mock container CLI, nft policy mount, and private-brain rejection', async t => {
    const tmp = mkdtempSync(join(tmpdir(), 'c1-microvm-mock-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const binDir = join(tmp, 'bin')
    const homeDir = join(tmp, 'home')
    const workDir = join(tmp, 'workspace')
    const workBrainDir = join(homeDir, '.mec', 'brains', 'work-brain')
    const privateBrainDir = join(homeDir, '.mec', 'brains', 'private-brain')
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
    const caCertHost = join(tmp, 'egress-ca.pem')
    writeFileSync(udsProxySock, '', 'utf8')
    writeFileSync(caCertHost, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n', { mode: 0o600 })

    const handle = await adapter.start({
      sessionId: 'sess_vm_1',
      runId: 'run_vm_1',
      cwd: workDir,
      homeDir,
      workBrainDir,
      udsProxySocketPath: udsProxySock,
      caCertPath: caCertHost,
      egressSessionToken: 'aiust_v1.vm.tok',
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
    assert.ok(joinedArgs.includes('MEC_EGRESS_VSOCK_PORT=10808'))
    assert.ok(joinedArgs.includes('MEC_EGRESS_PROXY_PORT=10808'))
    assert.ok(joinedArgs.includes('HTTP_PROXY=http://mec:aiust_v1.vm.tok@127.0.0.1:10808'))
    assert.ok(joinedArgs.includes('HTTPS_PROXY=http://mec:aiust_v1.vm.tok@127.0.0.1:10808'))
    assert.ok(joinedArgs.includes('http_proxy=http://mec:aiust_v1.vm.tok@127.0.0.1:10808'))
    assert.ok(joinedArgs.includes('https_proxy=http://mec:aiust_v1.vm.tok@127.0.0.1:10808'))
    assert.ok(joinedArgs.includes('SSL_CERT_FILE=/etc/aiu/egress-ca.pem'))
    assert.ok(joinedArgs.includes('NODE_EXTRA_CA_CERTS=/etc/aiu/egress-ca.pem'))
    assert.ok(joinedArgs.includes('GIT_SSL_CAINFO=/etc/aiu/egress-ca.pem'))
    assert.equal(joinedArgs.includes(`${udsProxySock}:/run/aiu/egress.sock`), false)
    assert.ok(joinedArgs.includes(`${workDir}:${workDir}:rw`))
    assert.ok(joinedArgs.includes(`${workBrainDir}:${workBrainDir}:ro`))
    assert.ok(!joinedArgs.includes('private-brain'))

    await adapter.dispose(handle)
  })

  it('supports injectable AppleContainerCliTransport runner without local container binary', async t => {
    const tmp = mkdtempSync(join(tmpdir(), 'm1-apple-container-transport-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const workDir = join(tmp, 'workspace')
    const homeDir = join(tmp, 'home')
    const workBrainDir = join(homeDir, '.mec', 'brains', 'work-brain')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(workBrainDir, { recursive: true })

    const calls: string[] = []
    let lastChildStdin: PassThrough | null = null
    const transport: AppleContainerCliTransport = {
      async version() {
        calls.push('version')
        return { exitCode: 0, stdout: 'container 0.3.0-injected', stderr: '' }
      },
      async runCheck({ args }) {
        calls.push(`runCheck:${args.join(' ')}`)
        if (args.includes('/bin/cat')) {
          const target = args[args.indexOf('/bin/cat') + 1] ?? ''
          const hasVol = args.includes('--volume')
          if (!hasVol) return { exitCode: 1, stdout: '', stderr: 'No such file or directory' }
          return { exitCode: 0, stdout: readFileSync(target, 'utf8'), stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      spawnRun({ args }) {
        calls.push(`spawnRun:${args.join(' ')}`)
        const child = new EventEmitter() as unknown as ChildProcess
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        ;(child as unknown as { stdin: PassThrough }).stdin = stdin
        ;(child as unknown as { stdout: PassThrough }).stdout = stdout
        ;(child as unknown as { stderr: PassThrough }).stderr = stderr
        ;(child as unknown as { pid: number }).pid = 51515
        lastChildStdin = stdin
        stdin.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8')
          stdout.write(`TRANSPORT:${text}`)
          if (text.includes('finish')) {
            queueMicrotask(() => child.emit('close', 0, null))
          }
        })
        return child
      },
      async stop({ containerName }) {
        calls.push(`stop:${containerName}`)
      },
      async remove({ containerName }) {
        calls.push(`remove:${containerName}`)
      },
    }

    const adapter = new MicroVmRuntimeAdapter({ containerTransport: transport })
    const probe = await adapter.probe({ cwd: workDir, homeDir, workBrainDir })
    assert.equal(probe.available, true)
    assert.equal(probe.version, 'container 0.3.0-injected')
    assert.equal(probe.canaryPassed, true)

    const handle = await adapter.start({
      sessionId: 'sess_transport_1',
      runId: 'run_transport_1',
      cwd: workDir,
      homeDir,
      workBrainDir,
      sandboxTier: 'microvm',
      prompt: 'hello-transport',
    })
    assert.equal(handle.appliedSandboxTier, 'microvm')
    assert.ok(lastChildStdin)

    const eventsPromise = collectEvents(adapter.events(handle), (e) => e.type === 'exited', 5_000)
    await adapter.steer(handle, { message: 'finish', action: 'conclude_now' })
    const events = await eventsPromise
    assert.ok(events.some((e) => e.type === 'completed'))
    assert.ok(events.some((e) => e.type === 'exited' && e.exitCode === 0))

    await adapter.dispose(handle)
    assert.ok(calls.some((c) => c.startsWith('remove:aiu-vm-sess_transport_1')))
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

  it('preserves core/main.ts live defaults (port 8766, observeOnly false, ~/.mec/super-agent.sqlite) and wires harness/KB', async t => {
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
      model: 'Aiden/aiu-gpt-6-astra',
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
            model: 'Aiden/aiu-gpt-6-astra',
            latencyMs: 1,
          }
        }
        return {
          text: 'Draft prepared with human confirmation required.',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, totalTokens: 20 },
          model: 'Aiden/aiu-gpt-6-astra',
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
        'X-MEC-Token': token,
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
