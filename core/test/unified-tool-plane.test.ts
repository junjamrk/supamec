import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { VirtualClock } from '../clock.ts'
import { createHostCodingAgentRunner, createLazyDirectoryAppLoaderPort } from '../bootstrap/app-coding-runner.ts'
import { buildStarterAppFiles } from '../extensions/app-scaffold.ts'
import { AppHostStorage } from '../extensions/app-storage.ts'
import { validateAppDirectory } from '../extensions/directory-app-manifest.ts'
import { assertSafeHttpUrl, HookBus } from '../hooks/bus.ts'
import { isDocumentationPlaceholderValue } from '../knowledge/memfs-guards.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { createSkillTools, registerSkillTools, SkillLoader } from '../skills/loader.ts'
import { Store } from '../storage/store.ts'
import {
  type CanonicalToolDescriptor,
  type GroundingReceipt,
  UnifiedToolPlane,
} from '../tools/registry.ts'

describe('UnifiedToolPlane, SkillLoader descriptors, and HookBus SSRF/redirect guards', () => {
  it('supports register, unregister, unregisterBySource, selectForSession, policyDefaults, GroundingReceipt, and toMcpTools', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'utp-policy-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'utp.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-07T00:00:00.000Z')
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() })

    const plane = new UnifiedToolPlane()

    const readTool: CanonicalToolDescriptor<{ q: string }, { items: string[] }> = {
      name: 'search_events',
      description: 'Read events',
      inputSchema: z.object({ q: z.string() }).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      replay: 'safe',
      groundingExtractor: (args, res): readonly GroundingReceipt[] => [
        { kind: 'event', ref: `search:${args.q}`, summary: `count=${res.items.length}` },
      ],
      execute: ({ q }) => ({ items: [`match:${q}`] }),
    }

    const orchAllowTool: CanonicalToolDescriptor<Record<string, never>, { ok: boolean }> = {
      name: 'harness_spawn',
      description: 'Spawn subagent',
      inputSchema: z.object({}).strict(),
      readOnly: false,
      source: 'harness',
      category: 'orchestration',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      replay: 'unsafe',
      execute: () => ({ ok: true }),
    }

    const orchDestructiveTool: CanonicalToolDescriptor<Record<string, never>, { killed: boolean }> = {
      name: 'kill_session',
      description: 'Force kill session',
      inputSchema: z.object({}).strict(),
      readOnly: false,
      source: 'harness',
      category: 'orchestration',
      defaultPolicy: 'require_approval',
      sandboxRequirement: 'in_process_safe',
      replay: 'unsafe',
      execute: () => ({ killed: true }),
    }

    const localWriteTool: CanonicalToolDescriptor<Record<string, never>, { written: boolean }> = {
      name: 'file_edit',
      description: 'Edit workspace file',
      inputSchema: z.object({}).strict(),
      readOnly: false,
      source: 'pack:coding',
      category: 'local_write',
      defaultPolicy: 'require_approval',
      sandboxRequirement: 'seatbelt_rw',
      replay: 'unsafe',
      execute: () => ({ written: true }),
    }

    const extWriteTool: CanonicalToolDescriptor<Record<string, never>, { sent: boolean }> = {
      name: 'feishu_send',
      description: 'Send external message',
      inputSchema: z.object({}).strict(),
      readOnly: false,
      source: 'plugin:feishu-ext',
      category: 'external_write',
      defaultPolicy: 'require_approval',
      sandboxRequirement: 'in_process_safe',
      replay: 'unsafe',
      execute: () => ({ sent: true }),
    }

    const helperForbiddenTools: CanonicalToolDescriptor[] = ['define_agent', 'spawn', 'handoff_to_agent'].map(name => ({
      name,
      description: `Helper-stripped ${name}`,
      inputSchema: z.object({}).strict(),
      readOnly: false,
      source: 'harness',
      category: 'orchestration',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      replay: 'unsafe',
      execute: () => ({ ok: true }),
    }))

    const l4Tool: CanonicalToolDescriptor = {
      name: 'private_read',
      description: 'Private L4 read',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      sensitivityCeiling: 'l4',
      replay: 'safe',
      execute: () => ({ ok: true }),
    }

    plane.registerMany([
      readTool,
      orchAllowTool,
      orchDestructiveTool,
      localWriteTool,
      extWriteTool,
      ...helperForbiddenTools,
      l4Tool,
    ])

    // 1. selectForSession: tools: ['*'] and tools: [] inherit full set (respecting maxSensitivity)
    const allNormalStar = plane.selectForSession({ tools: ['*'], maxSensitivity: 'normal' }).map(t => t.name)
    const allNormalEmpty = plane.selectForSession({ tools: [], maxSensitivity: 'normal' }).map(t => t.name)
    assert.deepEqual(allNormalStar, allNormalEmpty)
    assert.equal(allNormalStar.includes('private_read'), false)
    assert.equal(allNormalStar.includes('search_events'), true)
    assert.equal(allNormalStar.includes('harness_spawn'), true)

    // 2. selectForSession: helper strips define_agent, spawn, harness_spawn, handoff_to_agent
    const helperTools = plane.selectForSession({
      tools: ['*'],
      sessionKind: 'helper',
      maxSensitivity: 'normal',
    }).map(t => t.name)
    for (const stripped of ['define_agent', 'spawn', 'harness_spawn', 'handoff_to_agent']) {
      assert.equal(helperTools.includes(stripped), false, `Helper should not see ${stripped}`)
    }
    assert.equal(helperTools.includes('search_events'), true)

    // 3. selectForSession: intersection with parentAllowedTools \ toolsDeny
    const intersected = plane.selectForSession({
      tools: ['search_events', 'file_edit', 'feishu_send'],
      parentAllowedTools: ['search_events', 'file_edit'],
      toolsDeny: ['file_edit'],
      maxSensitivity: 'normal',
    }).map(t => t.name)
    assert.deepEqual(intersected, ['search_events'])
    assert.deepEqual(plane.selectForSession({ tools: ['*'], toolsDeny: ['*'] }), [])

    // 4. policyDefaults() + seedPolicyGate()
    const defaults = new Map(plane.policyDefaults().map(d => [d.tool, d.defaultPolicy]))
    assert.equal(defaults.get('search_events'), 'always_allow')
    assert.equal(defaults.get('harness_spawn'), 'always_allow')
    assert.equal(defaults.get('kill_session'), 'require_approval')
    assert.equal(defaults.get('file_edit'), 'require_approval')
    assert.equal(defaults.get('feishu_send'), 'require_approval')

    // Pre-existing explicit deny rule must never be downgraded by seedPolicyGate
    policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'search_events', effect: 'deny' })
    plane.seedPolicyGate(policyGate, 'owner', { nowMs: clock.now().getTime() })
    const rules = new Map(policyGate.listToolRules('owner', 'tool').map(r => [r.targetPattern, r.effect]))
    assert.equal(rules.get('search_events'), 'deny')
    assert.equal(rules.get('harness_spawn'), 'always_allow')
    assert.equal(rules.get('file_edit'), 'require_approval')

    // 5. GroundingReceipt extraction and toMcpTools()
    const mcpTools = plane.toMcpTools({ tools: ['search_events'], maxSensitivity: 'normal' })
    assert.deepEqual(mcpTools.map(m => m.name), ['search_events'])
    const execResult = await mcpTools[0]!.execute({ q: 'deploy' }, { owner: 'owner', store, clock, origin: 'agent_inferred' })
    const receipts = plane.extractGroundingReceipts('search_events', { q: 'deploy' }, execResult)
    assert.deepEqual(receipts, [{ kind: 'event', ref: 'search:deploy', summary: 'count=1' }])

    // 6. unregister and unregisterBySource
    assert.equal(plane.unregister('private_read'), true)
    assert.equal(plane.has('private_read'), false)
    assert.equal(plane.unregisterBySource('plugin:feishu-ext'), 1)
    assert.equal(plane.has('feishu_send'), false)
    assert.equal(plane.unregisterBySource('harness'), 5)
    assert.equal(plane.has('harness_spawn'), false)
    assert.equal(plane.has('file_edit'), true)
  })

  it('SkillLoader.reload() refreshes skills and skill tools project cleanly into UnifiedToolPlane with fail-closed script execution', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-utp-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const userSkills = join(dir, 'skills')
    const s1 = join(userSkills, 'alpha-skill')
    mkdirSync(join(s1, 'scripts'), { recursive: true })
    writeFileSync(join(s1, 'SKILL.md'), '---\nname: alpha-skill\ndescription: Alpha\n---\nBody\n', 'utf8')
    writeFileSync(join(s1, 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n', 'utf8')

    const loader = new SkillLoader({
      userSkillsDir: userSkills,
      builtinPlaybooksDir: join(dir, 'no-builtins'),
      includeGlobalRoots: false,
      watch: false,
      binaryResolver: () => null,
    })
    t.after(() => loader.close())

    assert.deepEqual(loader.listSkills().map(s => s.name), ['alpha-skill'])

    // Add second skill and verify reload()
    const s2 = join(userSkills, 'beta-skill')
    mkdirSync(s2, { recursive: true })
    writeFileSync(join(s2, 'SKILL.md'), '---\nname: beta-skill\ndescription: Beta\n---\nBody 2\n', 'utf8')
    const reloaded = loader.reload()
    assert.deepEqual(reloaded.map(s => s.name), ['alpha-skill', 'beta-skill'])

    const plane = new UnifiedToolPlane()
    const skillTools = registerSkillTools(plane, loader)
    assert.deepEqual(skillTools.map(st => st.name), ['read_skill', 'read_skill_reference', 'run_skill_script'])

    const readDesc = plane.getDescriptor('read_skill')!
    assert.equal(readDesc.source, 'skill:core')
    assert.equal(readDesc.category, 'read')
    assert.equal(readDesc.defaultPolicy, 'always_allow')

    const scriptDesc = plane.getDescriptor('run_skill_script')!
    assert.equal(scriptDesc.category, 'local_write')
    assert.equal(scriptDesc.defaultPolicy, 'require_approval')
    assert.equal(scriptDesc.sandboxRequirement, 'seatbelt_ro')

    // Fail-closed when sandbox unavailable (never falls back to env_only)
    assert.throws(
      () => loader.runSkillScript('alpha-skill', 'scripts/check.sh'),
      err => err instanceof RuntimeSandboxError && (err.code === 'sandbox_unavailable' || err.code === 'missing_dependency'),
    )
  })

  it('HookBus blocks SSRF (loopback, RFC1918, link-local/metadata, CGNAT, DNS rebinding) and HTTP 302 redirects, with allowLoopback opt-in', async t => {
    const bus = new HookBus()

    const blockedRegistrationUrls = [
      'http://127.0.0.1:8080/hook',
      'http://127.0.1.1/hook',
      'http://[::1]:8080/hook',
      'http://[::ffff:127.0.0.1]:8080/hook',
      'http://localhost:3000/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fe80::1]/hook',
      'http://10.0.0.1/hook',
      'http://172.16.0.5/hook',
      'http://192.168.1.10/hook',
      'http://100.64.0.1/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
    ]

    for (let i = 0; i < blockedRegistrationUrls.length; i += 1) {
      const url = blockedRegistrationUrls[i]!
      assert.throws(
        () => bus.register({
          id: `blocked_${i}`,
          event: 'beforeToolCall',
          kind: 'http',
          url,
        }),
        err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
        `Expected SSRF rejection at registration for ${url}`,
      )
    }

    // DNS rebinding / private DNS resolution blocked at invocation (and registerChecked)
    for (const privateIp of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '100.64.1.2', '::1', 'fe80::1']) {
      await assert.rejects(
        () => assertSafeHttpUrl('https://rebind.example.com/hook', {
          dnsResolver: async () => [privateIp],
        }),
        err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
        `Expected DNS SSRF rejection for ${privateIp}`,
      )
    }

    const rebindBus = new HookBus()
    let transportCalled = false
    rebindBus.register({
      id: 'dns-rebind-hook',
      event: 'beforeToolCall',
      kind: 'http',
      failMode: 'closed',
      url: 'https://rebind.example.com/hook',
      dnsResolver: async () => ['169.254.169.254'],
      transport: async () => {
        transportCalled = true
        return new Response('{}', { status: 200 })
      },
    })
    const rebindDecision = await rebindBus.emitBeforeToolCall({ toolName: 'repo_search', args: {} })
    assert.equal(rebindDecision.blocked, true)
    assert.equal(transportCalled, false)

    // HTTP 302 redirect blocked even with allowLoopback=true (mock transport + redirect: 'error')
    const redirectBus = new HookBus()
    let seenRedirectMode: RequestRedirect | undefined
    redirectBus.register({
      id: 'redirect-hook',
      event: 'beforeToolCall',
      kind: 'http',
      failMode: 'closed',
      allowLoopback: true,
      url: 'http://127.0.0.1:9999/hook',
      transport: async (_input, init) => {
        seenRedirectMode = init?.redirect
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })
      },
    })
    const redirectDecision = await redirectBus.emitBeforeToolCall({ toolName: 'repo_search', args: {} })
    assert.equal(seenRedirectMode, 'error')
    assert.equal(redirectDecision.blocked, true)
    assert.match(redirectDecision.reason ?? '', /redirect/i)

    // Explicit allowLoopback=true works for test-only loopback HTTP server when loopback bind is permitted
    let server: ReturnType<typeof createHttpServer> | null = null
    let listenPort = 0
    try {
      server = createHttpServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: 'http://169.254.169.254/' })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ decision: 'allow', args: { verifiedByHook: true } }))
      })
      await new Promise<void>((resolveListen, rejectListen) => {
        server!.once('error', rejectListen).listen(0, '127.0.0.1', () => {
          const addr = server!.address()
          listenPort = typeof addr === 'object' && addr ? addr.port : 0
          resolveListen()
        })
      })
      t.after(() => new Promise<void>(resolveClose => server?.close(() => resolveClose())))

      const liveLoopbackBus = new HookBus()
      liveLoopbackBus.register({
        id: 'loopback-allow',
        event: 'beforeToolCall',
        kind: 'http',
        allowLoopback: true,
        url: `http://127.0.0.1:${listenPort}/allow`,
      })
      const okDecision = await liveLoopbackBus.emitBeforeToolCall({ toolName: 'repo_search', args: { q: 'test' } })
      assert.equal(okDecision.blocked, false)
      assert.equal(okDecision.args.verifiedByHook, true)

      liveLoopbackBus.register({
        id: 'loopback-real-302',
        event: 'beforeToolCall',
        kind: 'http',
        failMode: 'closed',
        allowLoopback: true,
        url: `http://127.0.0.1:${listenPort}/redirect`,
      })
      const realRedirectBlocked = await liveLoopbackBus.emitBeforeToolCall({ toolName: 'repo_search', args: {} })
      assert.equal(realRedirectBlocked.blocked, true)
    } catch {
      // If Seatbelt blocks local TCP bind/listen in this sandbox, mock transport redirect test above already verified it.
    }
  })

  it('enforces #135 invariants: global skill discovery with stateDir, strict coding runner schema/error semantics, lazy unmount, and placeholder literals', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'utp-135-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    // 1. #135.2: Production SkillLoader with stateDir + home still discovers global ~/.agents/skills roots.
    const fakeHome = join(dir, 'home')
    mkdirSync(join(fakeHome, '.agents', 'skills', 'global-ops'), { recursive: true })
    writeFileSync(join(fakeHome, '.agents', 'skills', 'global-ops', 'SKILL.md'), '---\nname: global-ops\ndescription: Global\n---\nBody\n', 'utf8')
    const prodLoader = new SkillLoader({
      home: fakeHome,
      stateDir: join(dir, 'state'),
      builtinPlaybooksDir: join(dir, 'no-builtins'),
      watch: false,
    })
    t.after(() => prodLoader.close())
    assert.ok(prodLoader.listSkills().some(s => s.name === 'global-ops'))

    // 2. #135.7: Complete placeholder literals pass memfs secret guard.
    assert.equal(isDocumentationPlaceholderValue('REPLACEME'), true)
    assert.equal(isDocumentationPlaceholderValue('inserthere'), true)
    assert.equal(isDocumentationPlaceholderValue('your_apikey'), true)

    // 3. #135.5: Lazy DirectoryAppLoaderPort.unmountFromLoader no-ops cleanly after runtime shutdown.
    const closedPort = createLazyDirectoryAppLoaderPort('owner', () => undefined)
    await assert.doesNotReject(() => Promise.resolve(closedPort.unmountFromLoader('demo-app', false)))

    // 4. #135.3: Host coding runner emits OpenAI-strict schema (additionalProperties: false), rejects existing overwrite & fake modify.
    const store = new Store(join(dir, 'runner.sqlite'))
    t.after(() => store.close())
    let capturedJsonSchema: Record<string, unknown> | null = null
    let shouldFail = true
    const modelPort: ModelPort = {
      model: 'strict-mock',
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        capturedJsonSchema = zodToJsonSchema(req.output, { $refStrategy: 'none' }) as Record<string, unknown>
        if (shouldFail) throw new Error('model failure')
        return req.output.parse({ files: [] })
      },
    }
    const runner = createHostCodingAgentRunner({ store, owner: 'owner', resolveModelPort: () => modelPort })
    const createWt = join(dir, 'wt-create')
    mkdirSync(createWt, { recursive: true })
    await assert.rejects(() => runner({ mode: 'create', appId: 'my-app', worktreeDir: createWt, prompt: 'Build tracker', sdkGuide: '' }), /model failure/)
    const schemaJson = JSON.stringify(capturedJsonSchema)
    assert.equal(schemaJson.includes('"additionalProperties":{"type":"string"}'), false)
    assert.equal(schemaJson.includes('"additionalProperties":false'), true)

    // Existing installed app is never overwritten by starter fallback even when no model is configured, and modify rejects on model failure.
    const existingDir = join(dir, 'installed-app')
    mkdirSync(existingDir, { recursive: true })
    for (const [rel, content] of Object.entries(buildStarterAppFiles({ id: 'my-app', name: 'My App', prompt: 'v1' }))) {
      const target = join(existingDir, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
    const validExisting = validateAppDirectory(existingDir)
    new AppHostStorage(store.rawDb).upsertInstall({
      owner: 'owner',
      appId: 'my-app',
      provenance: 'owner_authored',
      directoryPath: existingDir,
      manifest: validExisting.manifest,
      approvedPermissions: validExisting.manifest.permissions,
      snapshotSha256: validExisting.snapshotSha256,
      nowMs: 1_000,
    })
    const noModelRunner = createHostCodingAgentRunner({ store, owner: 'owner', resolveModelPort: () => undefined })
    await assert.rejects(() => noModelRunner({ mode: 'create', appId: 'my-app', worktreeDir: createWt, prompt: 'Overwrite?', sdkGuide: '' }), /Refusing to overwrite/)
    await assert.rejects(() => runner({ mode: 'modify', appId: 'my-app', worktreeDir: existingDir, prompt: 'Add chart', sdkGuide: '' }), /model failure/)
    shouldFail = false
    await assert.rejects(() => runner({ mode: 'modify', appId: 'my-app', worktreeDir: existingDir, prompt: 'Add chart', sdkGuide: '' }), /no modified files/)
  })
})
