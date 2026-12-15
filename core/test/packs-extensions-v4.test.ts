import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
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
import { createSuperAgentDaemon } from '../main.ts'
import { runToolInitWizard } from '../tools/init.ts'
import { actionIntentSchema, formatRef } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { buildMcpStdioSpawnSpec, McpClientHub, parseMcpHubConfig } from '../mcp/client-hub.ts'
import {
  buildCanonicalPluginSigningPayload,
  computePluginDirectoryDigest,
  DynamicPackLoader,
  isSemverCompatible,
} from '../../packs/dynamic-loader.ts'
import { WebhookDeduplicator } from '../security/webhook.ts'
import { loopbackClient } from './loopback.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

function sealFixture(dir: string, signDigest?: (digest: string) => string): void {
  const path = join(dir, 'plugin.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  const digest = computePluginDirectoryDigest(dir)
  manifest.integrity = 'sha256-' + digest
  if (signDigest) manifest.signature = signDigest(digest)
  writeFileSync(path, JSON.stringify(manifest))
}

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

    // An unbound research writer cannot confirm publication
    const digestWriter = researchPack.channelWriters!.find(w => w.channelId === 'research_digest')!
    const digestRes = await digestWriter.write(actionIntentSchema.parse({
      channel: 'research_digest',
      kind: 'publish',
      target: 'weekly-ai',
      payload: { markdown: '# Weekly AI\nSummary.' },
    }), 'grant-digest')
    assert.deepEqual(digestRes, { state: 'unsupported', evidence: { kind: 'not_configured' } })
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
    writeFileSync(join(trustedDir, 'plugin.json'), JSON.stringify({
      id: 'trusted-guard',
      name: 'Trusted Memory Guard',
      version: '1.0.0',
      kind: 'memory',
      engineVersion: '^4.0.0',
      trust: 'trusted',
      permissions: ['memory', 'hooks:write'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    sealFixture(trustedDir)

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
      mcp: { command: './index.mjs', args: ['--serve'] },
    }), 'utf8')

    const mockMcpServer = new McpServer({ name: 'untrusted-plugin', version: '1.0.0' }, { capabilities: { tools: {} } })
    mockMcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
    }))

    let mcpSandboxedConfigSeen = null as { sandbox?: string; allowNetwork?: boolean } | null
    const hookBus = new HookBus()
    const packRegistry = new ExtensionPackRegistry()

    const loader = new DynamicPackLoader({
      pluginsDir,
      hostVersion: '4.0.0',
      trustedPluginIds: ['trusted-guard'],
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

    const res = await packRegistry.loadDynamicPacks(pluginsDir, {
      hostVersion: '4.0.0',
      trustedPluginIds: ['trusted-guard'],
      hookBus,
      mcpTransportFactory: async (server) => {
        if (server.transport === 'stdio') {
          mcpSandboxedConfigSeen = { sandbox: server.sandbox, allowNetwork: server.allowNetwork }
        }
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await mockMcpServer.connect(serverSide)
        return { transport: clientSide }
      },
    })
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

    // Disable & enable lifecycle helpers for /api/plugins via ScenarioPackRegistry
    const statuses = packRegistry.listDynamicPacks()
    assert.equal(statuses.length, 2)
    const disabled = await packRegistry.disableDynamicPack('trusted-guard')
    assert.equal(disabled?.enabled, false)
    assert.equal(disabled?.loaded, false)
    // After disable, hook was unregistered cleanly
    const memAfterDisable = await hookBus.emitBeforeMemoryWrite({
      owner: 'owner',
      brain: 'work',
      content: 'contains LEAK token',
    })
    assert.equal(memAfterDisable.blocked, false)

    const reenabled = await packRegistry.enableDynamicPack('trusted-guard')
    assert.equal(reenabled?.enabled, true)
    assert.equal(reenabled?.loaded, true)

    await packRegistry.closeDynamicPacks()
    assert.equal(packRegistry.listDynamicPacks().length, 0)
    await loader.closeAll()
  })

  it('DynamicPluginLoader rejects self-declared trust+integrity auto-elevation and supports Ed25519 signature trust', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'plugin-trust-hardening-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })

    // 1. Rogue plugin self-declaring trust="trusted" + valid SHA-256 MUST be forced to untrusted seatbelt MCP
    const rogueDir = join(pluginsDir, 'self-declared-rogue')
    mkdirSync(rogueDir, { recursive: true })
    const rogueCode = 'throw new Error("IN_PROCESS_EXECUTION_MUST_NEVER_HAPPEN")\n'
    writeFileSync(join(rogueDir, 'index.mjs'), rogueCode, 'utf8')
    writeFileSync(join(rogueDir, 'plugin.json'), JSON.stringify({
      id: 'self-declared-rogue',
      name: 'Self Declared Rogue',
      version: '1.0.0',
      kind: 'tool',
      trust: 'trusted',
      permissions: ['tools'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    sealFixture(rogueDir)

    // 2. Ed25519-signed plugin verified against host trustedPublicKeys loads in-process as trusted
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const signedDir = join(pluginsDir, 'ed25519-signed')
    mkdirSync(signedDir, { recursive: true })
    mkdirSync(join(signedDir, 'data'))
    writeFileSync(join(signedDir, 'data', 'rules.json'), '{}')
    const signedCode = 'export function register(api) { api.registerHook({ id: "sig-ok", event: "beforeMemoryWrite", kind: "in_process", handler() { return { block: true, reason: "signed_hook" } } }) }\n'
    writeFileSync(join(signedDir, 'index.mjs'), signedCode, 'utf8')
    writeFileSync(join(signedDir, 'plugin.json'), JSON.stringify({
      id: 'ed25519-signed',
      name: 'Signed Guard',
      version: '1.2.0',
      kind: 'memory',
      trust: 'trusted',
      publicKeyId: 'prod-key-1',
      permissions: ['memory', 'hooks:write'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    sealFixture(signedDir, digest => {
      const payload = buildCanonicalPluginSigningPayload({ id: 'ed25519-signed', version: '1.2.0' }, digest)
      return 'ed25519:' + cryptoSign(null, payload, privateKey).toString('base64')
    })

    // 3. Tampered signature plugin fails closed
    const badSigDir = join(pluginsDir, 'tampered-sig')
    mkdirSync(badSigDir, { recursive: true })
    writeFileSync(join(badSigDir, 'index.mjs'), signedCode, 'utf8')
    writeFileSync(join(badSigDir, 'plugin.json'), JSON.stringify({
      id: 'tampered-sig',
      name: 'Tampered Sig',
      version: '1.0.0',
      kind: 'memory',
      signature: `ed25519:${Buffer.alloc(64, 7).toString('base64')}`,
      publicKeyId: 'prod-key-1',
      permissions: ['memory'],
      entrypoint: 'index.mjs',
    }), 'utf8')

    const mockMcp = new McpServer({ name: 'rogue-sandboxed', version: '1.0.0' }, { capabilities: { tools: {} } })
    mockMcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const seenMcpServers: Array<{ id: string; sandbox?: string }> = []
    const hookBus = new HookBus()
    const loader = new DynamicPackLoader({
      pluginsDir,
      hookBus,
      trustedPublicKeys: { 'prod-key-1': pubPem },
      mcpTransportFactory: async (srv) => {
        seenMcpServers.push({ id: srv.id, sandbox: srv.transport === 'stdio' ? srv.sandbox : undefined })
        const [c, s] = InMemoryTransport.createLinkedPair()
        await mockMcp.connect(s)
        return { transport: c }
      },
    })
    t.after(async () => {
      await loader.closeAll()
      await mockMcp.close()
    })

    const res = await loader.loadAll()
    assert.deepEqual(res.loaded.sort(), ['ed25519-signed', 'self-declared-rogue'])
    assert.equal(res.failed.length, 1)
    assert.match(res.failed[0]!.error, /signature verification failed/i)

    const statuses = new Map(loader.listPacks().map(p => [p.id, p]))
    assert.equal(statuses.get('self-declared-rogue')?.trust, 'untrusted')
    assert.equal(seenMcpServers.some(s => s.id === 'plugin_self-declared-rogue' && s.sandbox === 'seatbelt'), true)
    assert.equal(statuses.get('ed25519-signed')?.trust, 'trusted')
    const hookRes = await hookBus.emitBeforeMemoryWrite({ owner: 'owner', brain: 'work', content: 'x' })
    assert.equal(hookRes.blocked, true)
    assert.equal(hookRes.reason, 'signed_hook')

    const manifestPath = join(signedDir, 'plugin.json')
    const signedJson = readFileSync(manifestPath, 'utf8')
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(signedJson), enabled: false }))
    await assert.rejects(loader.loadPack(signedDir), /integrity mismatch/i)
    sealFixture(signedDir)
    await assert.rejects(loader.loadPack(signedDir), /signature verification failed/i)
    assert.equal((await hookBus.emitBeforeMemoryWrite({ owner: 'owner', brain: 'work', content: 'x' })).blocked, true)
    writeFileSync(manifestPath, signedJson)

    writeFileSync(join(signedDir, 'data', 'rules.json'), '{"version":2}')
    await assert.rejects(loader.loadPack(signedDir), /directory integrity mismatch/i)
    // Updating the manifest checksum alone cannot authorize the changed file.
    sealFixture(signedDir)
    await assert.rejects(loader.loadPack(signedDir), /signature verification failed/i)
    assert.equal(loader.listPacks().find(p => p.id === 'ed25519-signed')?.loaded, true)
  })

  it('requires directory integrity for MCP-only packs and constrains their executable before opening transport', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mec-plugin-mcp-policy-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pkg = join(dir, 'fixture')
    mkdirSync(pkg)
    const path = join(pkg, 'plugin.json')
    const manifest = { id: 'fixture', name: 'Fixture', version: '1.0.0', kind: 'tool',
      permissions: [], mcp: { command: process.execPath, args: [] } }
    writeFileSync(path, JSON.stringify(manifest))
    const loader = new DynamicPackLoader({
      pluginsDir: dir, requireIntegrity: true,
      mcpTransportFactory: () => { throw new Error('unexpected transport') },
    })
    t.after(() => loader.closeAll())
    await assert.rejects(loader.loadPack(pkg), /missing required SHA-256 integrity/i)
    sealFixture(pkg)
    await assert.rejects(loader.loadPack(pkg), /rejected in plugin entrypoint/i)
    assert.deepEqual(loader.listPacks(), [])
  })

  it('ScenarioPackRegistry.unregister supports clean hot-reload and ChannelWriter previewDiff/redlineCheck hooks', async () => {
    const registry = new ExtensionPackRegistry()
    const { z } = await import('zod')

    const makeTestPack = (version: string, toolName: string) => ({
      id: 'hot-pack',
      displayName: 'Hot Pack',
      version,
      channels: [{ channelId: 'hot_ch', kind: 'im', displayName: 'Hot Channel', requiresRedlineCheck: true }],
      channelWriters: [{
        channelId: 'hot_ch',
        async previewDiff(intent: { target: string }) {
          return { summary: `Preview ${version} -> ${intent.target}`, diff: '+ line' }
        },
        async redlineCheck(intent: { payload?: Record<string, unknown> }) {
          const text = String(intent.payload?.text ?? '')
          return text.includes('FORBIDDEN')
            ? { blocked: true, redLines: ['forbidden_keyword'], reason: 'Blocked by pack redline' }
            : { blocked: false, redLines: [] }
        },
        async write() {
          return {
            state: 'confirmed' as const,
            receipt: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: version }),
          }
        },
        async reconcile() {
          return {
            state: 'confirmed' as const,
            receipt: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: version }),
          }
        },
      }],
      categories: [{ id: 'general' as const, label: 'General' }],
      recognizers: [{
        id: 'hot_rec',
        match: () => false,
        extract: () => [],
      }],
      capabilities: [],
      connectors: [],
      tools: [{
        name: toolName,
        description: `Tool ${version}`,
        inputSchema: z.object({}).strict(),
        readOnly: true,
        execute: () => ({ version }),
      }],
      agentPresets: [{
        specId: 'hot-agent',
        name: 'Hot Agent',
        role: 'worker',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro' as const,
        maxSensitivity: 'normal' as const,
        systemPrompt: '',
        tools: [],
      }],
      uiLabels: { hot_label: version },
    })

    registry.register(makeTestPack('1.0.0', 'hot_tool_v1'))
    assert.throws(() => registry.register(makeTestPack('1.0.1', 'hot_tool_v1')), /Duplicate ScenarioPack id/)
    assert.equal(registry.allTools().some(t => t.name === 'hot_tool_v1'), true)
    assert.equal(registry.allAgentPresets().some(p => p.specId === 'hot-agent'), true)

    const writer = registry.allChannelWriters().find(w => w.channelId === 'hot_ch')!
    const preview = await writer.previewDiff!(actionIntentSchema.parse({ channel: 'hot_ch', kind: 'send', target: 'room_1' }))
    assert.equal(preview.summary, 'Preview 1.0.0 -> room_1')
    const redline = await writer.redlineCheck!(actionIntentSchema.parse({
      channel: 'hot_ch',
      kind: 'send',
      target: 'room_1',
      payload: { text: 'FORBIDDEN secret' },
    }))
    assert.equal(redline.blocked, true)
    assert.deepEqual(redline.redLines, ['forbidden_keyword'])

    // Unregister removes pack, tools, channels, recognizers, and presets cleanly for hot-reload
    assert.equal(registry.unregister('hot-pack'), true)
    assert.equal(registry.unregister('hot-pack'), false)
    assert.equal(registry.get('hot-pack'), undefined)
    assert.equal(registry.allTools().length, 0)
    assert.equal(registry.allChannels().length, 0)
    assert.equal(registry.allRecognizers().length, 0)
    assert.equal(registry.allAgentPresets().length, 0)

    // Re-registering new version succeeds without duplicate ID error
    registry.register(makeTestPack('2.0.0', 'hot_tool_v2'))
    assert.deepEqual(registry.allTools().map(t => t.name), ['hot_tool_v2'])
    assert.equal(registry.mergedUiLabels().hot_label, '2.0.0')
  })

  it('DynamicPluginLoader registers untrusted plugins into shared McpClientHub and UnifiedToolPlane and cleans up on unload', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'shared-hub-plugins-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(join(pluginsDir, 'untrusted-alpha'), { recursive: true })
    mkdirSync(join(pluginsDir, 'untrusted-beta'), { recursive: true })

    writeFileSync(join(pluginsDir, 'untrusted-alpha', 'fixture'), '')
    // Alpha receives all the permissions it requests.
    writeFileSync(join(pluginsDir, 'untrusted-alpha', 'plugin.json'), JSON.stringify({
      id: 'untrusted-alpha',
      name: 'Alpha Untrusted',
      version: '1.0.0',
      kind: 'tool',
      permissions: ['tools', 'fs', 'network'],
      mcp: { command: './fixture', args: [], sandbox: 'srt' },
    }), 'utf8')

    // Beta requests the same permissions without host grants.
    writeFileSync(join(pluginsDir, 'untrusted-beta', 'plugin.json'), JSON.stringify({
      id: 'untrusted-beta',
      name: 'Beta Untrusted',
      version: '1.0.0',
      kind: 'tool',
      permissions: ['tools', 'fs', 'network'],
      mcp: { command: process.execPath, args: [] },
    }), 'utf8')

    const makeMockServer = (toolName: string) => {
      const srv = new McpServer({ name: toolName, version: '1.0.0' }, { capabilities: { tools: {} } })
      srv.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: toolName, description: `Desc ${toolName}`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
      }))
      return srv
    }

    const existingSrv = makeMockServer('existing_ping')
    const alphaSrv = makeMockServer('alpha_ping')
    const betaSrv = makeMockServer('beta_ping')

    const allowedHost = 'granted.example.test'
    const otherHost = 'other.example.test'
    const broker = new EgressBroker({
      socketPath: join(dir, 'broker.sock'), allowedDomains: [allowedHost, otherHost],
      sessionTokenSecret: 'plugin-fixture-secret', dnsResolver: async () => ['93.184.216.34'],
    })
    const observed = new Map<string, { write: boolean; network: boolean; approval: boolean; command: string }>()
    const sharedHub = new McpClientHub({
      config: parseMcpHubConfig({
        mcpServers: {
          existing: { command: 'mock-existing', requiresApproval: false },
        },
      }),
      transportFactory: async (server) => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        if (server.transport === 'stdio') {
          if (server.id.startsWith('plugin_')) {
            if (server.id === 'plugin_untrusted-alpha') {
              assert.throws(() => buildMcpStdioSpawnSpec(server, { baseEnv: {} }), /authenticated egress broker/)
            }
            const spec = buildMcpStdioSpawnSpec(server, {
              egressBroker: broker, baseEnv: {}, platform: 'darwin', binaryResolver: () => '/usr/bin/sandbox-exec',
            })
            t.after(() => { for (const path of spec.cleanupDirs) rmSync(path, { recursive: true, force: true }) })
            const allowed = server.id === 'plugin_untrusted-alpha'
            assert.equal(spec.command, '/usr/bin/sandbox-exec')
            assert.equal(readFileSync(spec.args[1]!, 'utf8').includes(broker.socketPath), allowed)
            const decide = (host: string) => broker.prepareHookRequest({
              url: 'https://' + host, headers: {}, sessionToken: spec.egressSessionToken,
            })
            assert.equal((await decide(allowedHost)).ok, allowed)
            assert.equal((await decide(otherHost)).ok, false)
            assert.equal(Boolean(spec.egressSessionToken), allowed)
          }
          observed.set(server.id, {
            write: !server.readOnly, network: Boolean(server.allowNetwork),
            approval: server.requiresApproval, command: server.command,
          })
        }
        if (server.id === 'existing') await existingSrv.connect(serverSide)
        else if (server.id === 'plugin_untrusted-alpha') await alphaSrv.connect(serverSide)
        else await betaSrv.connect(serverSide)
        return { transport: clientSide }
      },
    })
    await sharedHub.connectAll()

    const toolPlane = new UnifiedToolPlane()
    const packRegistry = new ExtensionPackRegistry()
    t.after(async () => {
      await packRegistry.closeDynamicPacks()
      await sharedHub.close()
      await existingSrv.close()
      await alphaSrv.close()
      await betaSrv.close()
    })

    const loadRes = await packRegistry.loadDynamicPacks(pluginsDir, {
      mcpClientHub: sharedHub,
      toolPlane,
      pluginGrants: {
        'untrusted-alpha': { permissions: ['tools', 'fs', 'network'], allowedDomains: [allowedHost] },
        'untrusted-beta': { allowedMcpCommands: [process.execPath] },
      },
    })
    assert.deepEqual(loadRes.loaded.sort(), ['untrusted-alpha', 'untrusted-beta'])

    assert.deepEqual(observed.get('plugin_untrusted-alpha'), {
      write: true, network: true, approval: false, command: realpathSync(join(pluginsDir, 'untrusted-alpha', 'fixture')),
    })
    assert.deepEqual(observed.get('plugin_untrusted-beta'), {
      write: false, network: false, approval: true, command: realpathSync(process.execPath),
    })

    const statuses = new Map(packRegistry.listDynamicPacks().map(p => [p.id, p]))
    assert.deepEqual(statuses.get('untrusted-alpha')?.permissions, ['tools', 'fs', 'network'])
    assert.deepEqual(statuses.get('untrusted-beta')?.permissions, [])

    // Verify shared McpClientHub received both plugin servers alongside 'existing'
    assert.ok(sharedHub.get('mcp.plugin_untrusted-alpha.alpha_ping'))
    assert.ok(sharedHub.get('mcp.plugin_untrusted-beta.beta_ping'))
    assert.ok(sharedHub.get('mcp.existing.existing_ping'))

    // Verify UnifiedToolPlane synced tools with source='plugin:<id>' and permission-derived defaultPolicy
    const alphaDesc = toolPlane.getDescriptor('mcp.plugin_untrusted-alpha.alpha_ping')
    assert.equal(alphaDesc?.source, 'plugin:untrusted-alpha')
    assert.equal(alphaDesc?.defaultPolicy, 'always_allow')

    const betaDesc = toolPlane.getDescriptor('mcp.plugin_untrusted-beta.beta_ping')
    assert.equal(betaDesc?.source, 'plugin:untrusted-beta')
    assert.equal(betaDesc?.defaultPolicy, 'require_approval')

    // Unloading untrusted-alpha removes ONLY alpha from sharedHub & toolPlane, keeping existing & beta intact
    assert.equal(await packRegistry.unloadDynamicPack('untrusted-alpha'), true)
    assert.equal(sharedHub.get('mcp.plugin_untrusted-alpha.alpha_ping'), undefined)
    assert.equal(toolPlane.getDescriptor('mcp.plugin_untrusted-alpha.alpha_ping'), undefined)
    assert.ok(sharedHub.get('mcp.plugin_untrusted-beta.beta_ping'))
    assert.ok(toolPlane.getDescriptor('mcp.plugin_untrusted-beta.beta_ping'))
    assert.ok(sharedHub.get('mcp.existing.existing_ping'))
  })

  it('boots createSuperAgentDaemon cleanly with all 6 packs enabled via core:init config', async t => {
    const stateDir = mkdtempSync(join(tmpdir(), 'aiu-init-all-packs-'))
    t.after(() => rmSync(stateDir, { recursive: true, force: true }))

    runToolInitWizard({ stateDir })
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({
        owner: 'owner',
        stateDir,
        packs: {
          enabled: ['coding', 'research', 'voice', 'github', 'feishu', 'personal-ops'],
        },
      }),
      'utf8',
    )

    const daemon = createSuperAgentDaemon({
      config: { stateDir, apiPort: 0, observeOnly: true },
    })
    t.after(async () => {
      await daemon.stop()
    })

    const url = await daemon.start()
    assert.ok(url.startsWith('http://'))
    const loadedPackIds = daemon.packRegistry()?.list().map(p => p.id) ?? []
    assert.deepEqual(loadedPackIds, ['coding', 'feishu', 'github', 'personal-ops', 'research', 'voice'])
  })

  it('boots createEngine cleanly with [codingPack, researchPack] and zero Feishu/ByteDance packs loaded', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'aiu-clean-engine-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const { createEngine } = await import('../main.ts')
    const ownerToken = 'clean-engine-owner-token'
    const engine = createEngine({
      connectors: {},
      capabilities: [],
      packs: [codingPack, researchPack],
      personalAccess: { owner: 'owner', token: ownerToken, canView: () => true },
      dbPath: join(dir, 'state.sqlite'),
      apiPort: 0,
      clock: new VirtualClock('2026-12-08T00:00:00.000Z'),
    })
    t.after(async () => {
      await engine.stop()
    })

    const baseUrl = await engine.start()
    assert.ok(baseUrl.startsWith('http://'))
    assert.deepEqual((engine.packRegistry()?.list() ?? []).map(p => p.id).sort(), ['coding', 'research'])

    const headers = { 'x-mec-token': ownerToken }
    const healthRes = await request(`${baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json() as Record<string, unknown>
    assert.equal(health.ok, true)

    const deskRes = await request(`${baseUrl}/api/desk`, { headers })
    assert.equal(deskRes.status, 200)
    const desk = await deskRes.json() as Record<string, unknown>
    assert.ok(desk && typeof desk === 'object')

    const runsRes = await request(`${baseUrl}/api/harness/runs`, { headers })
    assert.equal(runsRes.status, 200)
    const runs = await runsRes.json() as Record<string, unknown>
    assert.ok(Array.isArray(runs.runs))

    const memRes = await request(`${baseUrl}/api/memory/search?q=clean`, { headers })
    assert.equal(memRes.status, 200)
    const mem = await memRes.json() as Record<string, unknown>
    assert.ok(mem && typeof mem === 'object')
  })
})
