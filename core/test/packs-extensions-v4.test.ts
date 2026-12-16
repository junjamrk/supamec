import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { bytedancePack, BYTEDANCE_MODEL_PRESETS, INTERNAL_DOMAIN_EXCLUSIONS } from '../../packs/bytedance/index.ts'
import { codingPack } from '../../packs/coding/index.ts'
import { feishuPack, FEISHU_DOMAIN_EXCLUSIONS } from '../../packs/feishu/index.ts'
import {
  createGitHubPack,
  GitHubCapability,
  githubPack,
  projectGitHubObligation,
  verifyGitHubWebhook,
} from '../../packs/github/index.ts'
import { researchPack } from '../../packs/research/index.ts'
import { ExtensionPackRegistry } from '../../packs/types.ts'
import {
  createOptionalLarkMinutesAdapter,
  createVoicePack,
  extractVoiceOpenLoops,
  voicePack,
  VoicePackService,
} from '../../packs/voice/index.ts'
import { VirtualClock } from '../clock.ts'
import { actionIntentSchema, formatRef } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import {
  DynamicPluginLoader,
  isSemverCompatible,
  PluginRegistry,
  WebhookDeduplicator,
} from '../plugins/sdk.ts'
import { Store } from '../storage/store.ts'

function isolatedGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('SuperAgent v4 Packs, De-Feishuization, GitHub, Voice, and Dynamic Plugin Loader', () => {
  it('moves Feishu/ByteDance domain exclusions, lark: protocol, and Aiden presets into pack policyDefaults', () => {
    // Domain-agnostic kernel registry with only coding, research, github has zero Feishu/ByteDance defaults
    const pureRegistry = new ExtensionPackRegistry()
    pureRegistry.register(codingPack)
    pureRegistry.register(researchPack)
    pureRegistry.register(githubPack)
    const pureDefaults = pureRegistry.mergedPolicyDefaults()
    assert.deepEqual(pureDefaults.isolatedDomainExclusions, [])
    assert.deepEqual(pureDefaults.allowedActionProtocols, ['https:', 'http:'])
    assert.deepEqual(pureDefaults.modelPresets, {})

    // Registering feishuPack & bytedancePack contributes their policyDefaults cleanly
    const fullRegistry = new ExtensionPackRegistry()
    fullRegistry.register(feishuPack)
    fullRegistry.register(bytedancePack)
    fullRegistry.register(codingPack)
    fullRegistry.register(researchPack)
    fullRegistry.register(githubPack)
    fullRegistry.register(voicePack)

    const merged = fullRegistry.mergedPolicyDefaults()
    for (const dom of FEISHU_DOMAIN_EXCLUSIONS) {
      assert.ok(merged.isolatedDomainExclusions.includes(dom), `Missing Feishu domain ${dom}`)
    }
    for (const dom of INTERNAL_DOMAIN_EXCLUSIONS) {
      assert.ok(merged.isolatedDomainExclusions.includes(dom), `Missing internal domain ${dom}`)
    }
    assert.ok(merged.allowedActionProtocols.includes('lark:'))
    assert.equal(merged.modelPresets.defaultModel, BYTEDANCE_MODEL_PRESETS.defaultModel)

    // ChannelWriters, agentPresets, routines, and uiPanels are aggregated across packs
    const writerIds = new Set(fullRegistry.allChannelWriters().map(w => w.channelId))
    for (const expected of ['feishu_cli', 'feishu_larkx', 'codebase_mr', 'github_pr', 'research_digest', 'local_git']) {
      assert.ok(writerIds.has(expected), `Missing ChannelWriter '${expected}'`)
    }
    assert.ok(fullRegistry.allAgentPresets().length >= 5)
    assert.ok(fullRegistry.allRoutines().some(r => r.kind === 'watch_diff'))
    assert.ok(fullRegistry.allUiPanels().length >= 4)
  })

  it('ChannelWriters (local_git, feishu_cli, research_digest) enforce grants and execute safely', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-writers-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    isolatedGit(repoDir, ['init', '-b', 'main'])
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n', 'utf8')
    isolatedGit(repoDir, ['add', '-A'])
    isolatedGit(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'])

    writeFileSync(join(repoDir, 'b.txt'), 'world\n', 'utf8')
    const localGitWriter = codingPack.channelWriters!.find(w => w.channelId === 'local_git')!
    const commitIntent = actionIntentSchema.parse({
      channel: 'local_git',
      kind: 'git_commit',
      target: repoDir,
      payload: { worktreePath: repoDir, message: 'feat: add b.txt' },
    })

    // Missing grant must deny fail-closed
    const denied = await localGitWriter.write(commitIntent, '')
    assert.equal(denied.state, 'denied')

    // Valid grant commits cleanly
    const committed = await localGitWriter.write(commitIntent, 'grant-local-1')
    assert.equal(committed.state, 'confirmed')

    // Feishu CLI writer fails closed when unbound or missing grant
    const feishuWriter = feishuPack.channelWriters!.find(w => w.channelId === 'feishu_cli')!
    const chatRef = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_123' })
    const imIntent = actionIntentSchema.parse({
      channel: 'feishu_cli',
      kind: 'send',
      target: chatRef,
      op: { kind: 'send', text: 'hello' },
    })
    assert.equal((await feishuWriter.write(imIntent, '')).state, 'denied')
    assert.equal((await feishuWriter.write(imIntent, 'grant-1')).state, 'unsupported')

    // Research digest writer confirms valid digest payload
    const digestWriter = researchPack.channelWriters!.find(w => w.channelId === 'research_digest')!
    const digestRes = await digestWriter.write(actionIntentSchema.parse({
      channel: 'research_digest',
      kind: 'publish',
      target: 'weekly-ai',
      payload: { markdown: '# Weekly AI\nSummary.' },
    }), 'grant-digest')
    assert.equal(digestRes.state, 'confirmed')
  })

  it('packs/github verifies HMAC-SHA256 webhooks, projects obligations, and executes R3-gated gh ChannelWriter', async () => {
    const secret = 'gh_whsec_test_12345'
    const dedupe = new WebhookDeduplicator({ ttlMs: 60_000, maxEntries: 64 })
    const prBody = JSON.stringify({
      action: 'review_requested',
      repository: { full_name: 'acme/rocket' },
      pull_request: {
        number: 77,
        title: 'Add v4 runtime',
        state: 'open',
        merged: false,
        user: { login: 'alice' },
        assignees: [],
        requested_reviewers: [{ login: 'bob' }],
        updated_at: '2026-12-06T12:00:00.000Z',
        html_url: 'https://github.com/acme/rocket/pull/77',
      },
    })
    const sig = `sha256=${createHmac('sha256', secret).update(prBody).digest('hex')}`

    const badSig = verifyGitHubWebhook({
      secret,
      rawBody: prBody,
      signature256Header: 'sha256=' + '0'.repeat(64),
      deliveryId: 'deliv_1',
      eventType: 'pull_request',
      deduplicator: dedupe,
    })
    assert.equal(badSig.ok, false)
    assert.equal(badSig.reason, 'invalid_signature')

    const verified = verifyGitHubWebhook({
      secret,
      rawBody: prBody,
      signature256Header: sig,
      deliveryId: 'deliv_1',
      eventType: 'pull_request',
      selfId: 'bob',
      deduplicator: dedupe,
    })
    assert.equal(verified.ok, true)
    assert.equal(verified.observation?.entityType, 'github.pull_request')
    assert.equal(verified.projectedObligation?.phase, 'pending_me')
    assert.equal(verified.projectedObligation?.direction, 'i_owe')

    // Replay delivery rejected
    const replay = verifyGitHubWebhook({
      secret,
      rawBody: prBody,
      signature256Header: sig,
      deliveryId: 'deliv_1',
      eventType: 'pull_request',
      deduplicator: dedupe,
    })
    assert.equal(replay.ok, false)
    assert.equal(replay.reason, 'duplicate_replay')

    // Author sees waiting_other when reviewers requested
    const authorObligation = projectGitHubObligation(verified.observation!, 'alice')
    assert.equal(authorObligation?.phase, 'waiting_other')
    assert.equal(authorObligation?.direction, 'owed_to_me')

    // GitHubCapability discover + projectObligation + pack tools + ChannelWriter
    const clock = new VirtualClock('2026-12-06T12:05:00.000Z')
    let writeCount = 0
    const ghPack = createGitHubPack({
      repositories: ['acme/rocket'],
      selfId: 'bob',
      capabilityTransport: {
        async listPullRequests(repo) {
          return [{
            kind: 'pull_request',
            repo,
            number: 77,
            title: 'Add v4 runtime',
            state: 'open',
            author: 'alice',
            assignees: [],
            requestedReviewers: ['bob'],
            updatedAt: '2026-12-06T12:00:00.000Z',
          }]
        },
        async listIssues() { return [] },
        async getPullRequest(repo, number) {
          return {
            kind: 'pull_request',
            repo,
            number,
            title: 'Add v4 runtime',
            state: 'merged',
            author: 'alice',
            assignees: [],
            requestedReviewers: [],
            updatedAt: '2026-12-06T12:05:00.000Z',
          }
        },
        async getIssue(repo, number) {
          return {
            kind: 'issue',
            repo,
            number,
            title: 'Issue',
            state: 'open',
            author: 'alice',
            assignees: ['bob'],
            requestedReviewers: [],
            updatedAt: '2026-12-06T12:05:00.000Z',
          }
        },
      },
      forgeTransport: {
        async getPullRequest(repo, number) {
          return { id: '77', number, repo, title: 'Add v4 runtime', state: 'open', headBranch: 'feat', baseBranch: 'main' }
        },
        async getPullRequestDiff() { return '' },
        async getCiLogs(_repo, runId) { return { runId, status: 'ok', logs: '' } },
        async executeWrite() {
          writeCount += 1
          return { receipt: 'https://github.com/acme/rocket/pull/77' }
        },
      },
    })

    const capEntry = ghPack.capabilities[0]!
    const cap = capEntry.create!(clock, { repositories: ['acme/rocket'], selfId: 'bob' }) as GitHubCapability
    const obsList = await cap.discover('prs')
    assert.equal(obsList.length, 1)
    assert.equal(cap.projectObligation(obsList[0]!, 'bob')?.phase, 'pending_me')

    const mergedObs = await cap.get(obsList[0]!.entityKey)
    assert.equal(cap.projectObligation(mergedObs, 'bob')?.phase, 'done')

    const prTool = ghPack.tools.find(t => t.name === 'github_pr_status')!
    const prRes = await prTool.execute({ repo: 'acme/rocket', number: 77 }, {} as never) as { ok: boolean; pullRequest: { state: string } }
    assert.equal(prRes.ok, true)
    assert.equal(prRes.pullRequest.state, 'merged')

    const ghWriter = ghPack.channelWriters!.find(w => w.channelId === 'github_pr')!
    const prIntent = actionIntentSchema.parse({
      channel: 'github_pr',
      kind: 'open_pr',
      target: 'acme/rocket',
      payload: { title: 'feat', body: 'ok', headBranch: 'feat', baseBranch: 'main' },
      redLines: ['git_push_or_mr'],
    })
    assert.equal((await ghWriter.write(prIntent, '')).state, 'denied')
    assert.equal((await ghWriter.write(prIntent, 'grant-gh')).state, 'confirmed')
    assert.equal(writeCount, 1)
  })

  it('packs/voice (R8) ingests local ASR transcripts + optional lark-vc summary into work-brain and open_loops', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-pack-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T16:00:00.000Z')
    const nowMs = clock.now().getTime()
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())

    const transcript = {
      meetingId: 'mtg_arch_01',
      title: 'v4 Architecture Sync',
      owner: 'owner',
      selfSpeaker: 'Alex',
      startedAtIso: '2026-12-06T15:00:00.000Z',
      source: 'macos_coreaudio_tap' as const,
      participants: ['Alex', 'Mia'],
      segments: [
        { speaker: 'Mia', startMs: 1000, text: 'Can you share the benchmark report tomorrow?' },
        { speaker: 'Alex', startMs: 5000, text: 'I will publish the v4 benchmark summary tonight.' },
        { speaker: 'Mia', startMs: 9000, text: '我来确认下周五的发布窗口。' },
      ],
    }

    const previewLoops = extractVoiceOpenLoops(transcript)
    assert.ok(previewLoops.some(l => l.direction === 'i_owe'))
    assert.ok(previewLoops.some(l => l.direction === 'owed_to_me'))

    const minutesAdapter = createOptionalLarkMinutesAdapter(async (meetingId) => ({
      meetingId,
      summary: 'Aligned on v4 rollout.',
      actionItems: [{ assignee: 'Alex', title: 'Tag release candidate', quote: 'Tag RC after tests' }],
    }))

    const svc = new VoicePackService({ dualBrain, store, minutesAdapter, nowMs: () => nowMs })
    const ingested = await svc.ingestTranscript(transcript)
    assert.equal(ingested.page?.brain, 'work')
    assert.equal(ingested.page?.slug, 'meetings/mtg_arch_01')
    assert.ok(ingested.openLoopsCreated.length >= 3)

    // Verify open_loops & entity_links rows persisted in SQLite
    const loopCount = store.rawDb.prepare('SELECT COUNT(*) AS c FROM open_loops').get() as { c: number }
    const linkCount = store.rawDb.prepare('SELECT COUNT(*) AS c FROM entity_links').get() as { c: number }
    assert.ok(loopCount.c >= 3)
    assert.ok(linkCount.c >= 6)

    // Private brain untouched
    assert.equal(dualBrain.readPage('private', 'meetings/mtg_arch_01', 'owner'), null)

    // Voice pack tools work
    const vPack = createVoicePack({ dualBrain, store })
    const extractTool = vPack.tools.find(tool => tool.name === 'voice_extract_open_loops')!
    const toolOut = await extractTool.execute({
      meetingId: 'mtg_2',
      title: 'Quick Sync',
      selfSpeaker: 'Alex',
      startedAtIso: '2026-12-06T16:00:00.000Z',
      segments: [{ speaker: 'Alex', startMs: 0, text: 'I will update docs' }],
    }, { owner: 'owner' } as never) as { ok: boolean; count: number }
    assert.equal(toolOut.ok, true)
    assert.equal(toolOut.count, 1)
  })

  it('DynamicPluginLoader enforces semver, SHA-256 integrity, permissions, untrusted MCP sandboxing, and HookBus bridging', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dynamic-plugins-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })

    assert.equal(isSemverCompatible('4.0.0', '^4.0.0'), true)
    assert.equal(isSemverCompatible('4.0.0', '>=3.5.0 <5.0.0'), true)
    assert.equal(isSemverCompatible('4.0.0', '^3.0.0'), false)
    assert.equal(isSemverCompatible('4.0.0', '>=5.0.0'), false)

    // 1. Trusted plugin with valid SHA-256 integrity, semver, declared permissions, and 14-event HookBus hook
    const trustedDir = join(pluginsDir, 'trusted-guard')
    mkdirSync(trustedDir, { recursive: true })
    const trustedEntryCode = [
      'export function register(api) {',
      '  api.registerHook({',
      '    id: "redact-secret",',
      '    event: "beforeMemoryWrite",',
      '    kind: "in_process",',
      '    handler(payload) {',
      '      if (String(payload.content || "").includes("LEAK")) {',
      '        return { block: true, reason: "plugin_blocked_leak" }',
      '      }',
      '    },',
      '  })',
      '}',
      '',
    ].join('\n')
    const trustedEntryPath = join(trustedDir, 'index.mjs')
    writeFileSync(trustedEntryPath, trustedEntryCode, 'utf8')
    const trustedSha = createHash('sha256').update(trustedEntryCode, 'utf8').digest('hex')
    writeFileSync(join(trustedDir, 'plugin.json'), JSON.stringify({
      id: 'trusted-guard',
      name: 'Trusted Memory Guard',
      version: '1.0.0',
      kind: 'memory',
      engineVersion: '^4.0.0',
      trust: 'trusted',
      integrity: `sha256-${trustedSha}`,
      permissions: ['memory', 'hooks:write'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    // 2. Tampered integrity plugin must fail
    const badHashDir = join(pluginsDir, 'bad-hash')
    mkdirSync(badHashDir, { recursive: true })
    writeFileSync(join(badHashDir, 'index.mjs'), 'export default {}\n', 'utf8')
    writeFileSync(join(badHashDir, 'plugin.json'), JSON.stringify({
      id: 'bad-hash',
      name: 'Bad Hash',
      version: '1.0.0',
      kind: 'tool',
      engineVersion: '^4.0.0',
      trust: 'trusted',
      integrity: `sha256-${'f'.repeat(64)}`,
      permissions: ['tools'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    // 3. Incompatible semver plugin must fail
    const badVerDir = join(pluginsDir, 'old-engine')
    mkdirSync(badVerDir, { recursive: true })
    writeFileSync(join(badVerDir, 'index.mjs'), 'export default {}\n', 'utf8')
    writeFileSync(join(badVerDir, 'plugin.json'), JSON.stringify({
      id: 'old-engine',
      name: 'Old Engine',
      version: '1.0.0',
      kind: 'tool',
      engineVersion: '^2.0.0',
      permissions: ['tools'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    // 4. Untrusted plugin is NEVER imported in-process; sandboxed to MCP subprocess
    const untrustedDir = join(pluginsDir, 'untrusted-mcp')
    mkdirSync(untrustedDir, { recursive: true })
    // Deliberately write invalid JS that would throw if imported in-process!
    writeFileSync(join(untrustedDir, 'index.mjs'), '<<< NOT_IMPORTED_IN_PROCESS >>>', 'utf8')
    writeFileSync(join(untrustedDir, 'plugin.json'), JSON.stringify({
      id: 'untrusted-mcp',
      name: 'Untrusted MCP Plugin',
      version: '1.0.0',
      kind: 'tool',
      engineVersion: '^4.0.0',
      permissions: ['tools'],
      mcp: { command: 'mock-mcp', args: ['--serve'] },
    }), 'utf8')

    const mockMcpServer = new McpServer({ name: 'untrusted-plugin', version: '1.0.0' }, { capabilities: { tools: {} } })
    mockMcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
    }))

    let mcpSandboxedConfigSeen = null as { sandbox?: string; allowNetwork?: boolean } | null
    const hookBus = new HookBus()
    const registry = new PluginRegistry()
    const packRegistry = new ExtensionPackRegistry()

    const loader = new DynamicPluginLoader({
      pluginsDir,
      hostVersion: '4.0.0',
      registry,
      hookBus,
      packRegistry,
      mcpTransportFactory: async (server) => {
        if (server.transport === 'stdio') {
          mcpSandboxedConfigSeen = { sandbox: server.sandbox, allowNetwork: server.allowNetwork }
        }
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await mockMcpServer.connect(serverSide)
        return { transport: clientSide }
      },
    })
    t.after(async () => {
      await loader.closeAll()
      await mockMcpServer.close()
    })

    const res = await loader.loadAll()
    assert.deepEqual(res.loaded.sort(), ['trusted-guard', 'untrusted-mcp'])
    assert.equal(res.failed.length, 2)
    assert.ok(res.failed.some(f => f.id === 'bad-hash' && /integrity/i.test(f.error)))
    assert.ok(res.failed.some(f => f.id === 'old-engine' && /incompatible/i.test(f.error)))

    // Untrusted plugin ran via sandboxed MCP transport (no network by default)
    assert.equal(mcpSandboxedConfigSeen?.sandbox, 'seatbelt')
    assert.equal(mcpSandboxedConfigSeen?.allowNetwork, false)

    // HookBus executes trusted plugin's beforeMemoryWrite hook
    const memBlocked = await hookBus.emitBeforeMemoryWrite({
      owner: 'owner',
      brain: 'work',
      content: 'contains LEAK token',
    })
    assert.equal(memBlocked.blocked, true)
    assert.equal(memBlocked.reason, 'plugin_blocked_leak')

    // Disable & enable lifecycle helpers for /api/plugins
    const statuses = loader.listPlugins()
    assert.equal(statuses.length, 2)
    const disabled = await loader.disablePlugin('trusted-guard')
    assert.equal(disabled?.enabled, false)
    assert.equal(disabled?.loaded, false)
    // After disable, hook was unregistered cleanly
    const memAfterDisable = await hookBus.emitBeforeMemoryWrite({
      owner: 'owner',
      brain: 'work',
      content: 'contains LEAK token',
    })
    assert.equal(memAfterDisable.blocked, false)

    const reenabled = await loader.enablePlugin('trusted-guard')
    assert.equal(reenabled?.enabled, true)
    assert.equal(reenabled?.loaded, true)

    await loader.closeAll()
    assert.equal(loader.listPlugins().length, 0)
  })
})
