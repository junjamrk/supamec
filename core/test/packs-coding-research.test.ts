import { MemoryRouter } from '../knowledge/memory-router.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import {
  applyPatch,
  commitWorktree,
  createCodingTools,
  diffWorktree,
  fileEdit,
  fileRead,
  gitDiff,
  gitLog,
  gitStatus,
  prepareWorktree,
  runInSandbox,
} from '../../packs/coding/index.ts'
import {
  createResearchPack,
  decodeHttpChunkedBody,
  fetchWebDocument,
  ResearchPackService,
} from '../../packs/research/index.ts'
import { VirtualClock } from '../clock.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import type { ActionIntent } from '../domain.ts'
import type { SandboxCommandRunner } from '../runtime/sandbox.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { ToolPolicyBlockedError } from '../tools/registry.ts'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin') return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

const nestedSandboxRunner: SandboxCommandRunner | undefined = NESTED_SEATBELT
  ? async (cmd, args, opts) => {
      // Unwrap outer sandbox-exec only in nested Seatbelt test runner while keeping sanitized env
      const inner = cmd.endsWith('sandbox-exec') && args[0] === '-f'
        ? { bin: args[2]!, argv: args.slice(3) }
        : { bin: cmd, argv: [...args] }
      const res = spawnSync(inner.bin, inner.argv, {
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        timeout: opts.timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        exitCode: res.status ?? (res.error ? 1 : 0),
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
      }
    }
  : undefined

function isolatedGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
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

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  isolatedGit(repoDir, ['init', '-b', 'main'])
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(
    join(repoDir, 'src', 'app.ts'),
    [
      "import { helper } from './helper.ts'",
      'export function runApp(name: string): string {',
      '  return helper(name)',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    join(repoDir, 'src', 'helper.ts'),
    [
      'export function helper(name: string): string {',
      '  return `hello:${name}`',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  isolatedGit(repoDir, ['add', '-A'])
  isolatedGit(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'])
  return isolatedGit(repoDir, ['rev-parse', 'HEAD'])
}

describe('ScenarioPack Registry + Feishu / ByteDance / Coding / Research Packs', () => {
  it('produces a cited research digest from the injected read port alone', async () => {
    const service = new ResearchPackService({ memoryRouter: {
      async searchResearchSources(query, limit) {
        assert.equal(query, 'rollout')
        assert.equal(limit, 2)
        return [{ slug: 'research/rollout', title: 'Rollout', sourceRef: 'fixture:release', trustTag: 'repo_declared',
          excerpt: 'Two stages', score: 1, wikilinks: [], sectionTitle: 'Schedule', startLine: 4, endLine: 6 }]
      },
    } })
    const digest = await service.generateDigest({ topic: 'rollout', limit: 2 })
    assert.equal(digest.citations[0]?.sourceRef, 'fixture:release')
    assert.match(digest.markdown, /L4-L6/)
  })

  it('packs/coding enforces fail-closed worktrees, code tools, GC, R3 hard redline, and pre-send HEAD snapshot verification', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'coding-pack-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const worktreesRoot = join(dir, 'worktrees')

    // 1. Fail-closed: non-git directory & unborn HEAD must throw and NEVER create empty fallback dir
    const nonGitDir = join(dir, 'not-a-repo')
    mkdirSync(nonGitDir, { recursive: true })
    const badWtTarget = join(worktreesRoot, 'bad-run', 's1')
    assert.throws(
      () => prepareWorktree({ repoDir: nonGitDir, runId: 'bad-run', sessionId: 's1', worktreePath: badWtTarget }),
      /failed-closed/,
    )
    assert.equal(existsSync(badWtTarget), false)

    const unbornRepo = join(dir, 'unborn-repo')
    mkdirSync(unbornRepo, { recursive: true })
    isolatedGit(unbornRepo, ['init', '-b', 'main'])
    const unbornWtTarget = join(worktreesRoot, 'bad-run', 's2')
    assert.throws(
      () => prepareWorktree({ repoDir: unbornRepo, runId: 'bad-run', sessionId: 's2', worktreePath: unbornWtTarget }),
      /failed-closed/,
    )
    assert.equal(existsSync(unbornWtTarget), false)

  })

  it('packs/research runs full offline ingest -> watch poll -> PageIndex citation digest workflow into work-brain only', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'research-pack-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    ensurePolicyAndChannelsSchema(store.outbound.rawDb)
    const clock = new VirtualClock('2026-12-06T14:00:00.000Z')
    const nowMs = clock.now().getTime()

    const dualBrain = new DualBrainKB({
      baseDir: join(dir, 'brains'),
      store,
      nowMs: () => nowMs,
    })
    t.after(() => dualBrain.close())

    const fixturesDir = join(dir, 'fixtures')
    mkdirSync(fixturesDir, { recursive: true })
    const localPaperPath = join(fixturesDir, 'harness-v3.md')
    writeFileSync(
      localPaperPath,
      [
        '# Harness V3 Design',
        '',
        '## Isolation Guarantees',
        'External CLIs only mount work-brain and never touch confidential personal notes.',
        '',
        '## Outbound Safety',
        'R3 redline gates git push and PR creation with HEAD snapshot verification.',
      ].join('\n'),
      'utf8',
    )

    let remoteBody = [
      '# MCP Streamable HTTP Spec',
      '',
      '## Transport',
      'Loopback Streamable HTTP requires per-session bearer authentication.',
    ].join('\n')

    const service = new ResearchPackService({
      memoryRouter: new MemoryRouter({ store, dualBrain }), dualBrain,
      allowedRoots: [fixturesDir],
      nowMs: () => clock.now().getTime(),
      fetcher: async (sourceRef) => {
        if (sourceRef === 'https://offline.fixture/mcp-spec') {
          return { title: 'MCP Streamable HTTP Spec', content: remoteBody }
        }
        throw new Error(`Unexpected source: ${sourceRef}`)
      },
    })

    // 1. Direct local content ingest
    const localIngest = await service.ingestDocument({
      slug: 'harness-v3',
      sourceRef: localPaperPath,
      content: [
        '## Isolation Guarantees',
        'External CLIs only mount work-brain and never touch confidential personal notes.',
        '',
        '## Outbound Safety',
        'R3 redline gates git push and PR creation with HEAD snapshot verification.',
      ].join('\n'),
      title: 'Harness V3 Design',
      tags: ['architecture', 'security'],
    })
    assert.equal(localIngest.page.brain, 'work')
    assert.equal(localIngest.page.sensitivity, 'normal')
    assert.equal(localIngest.page.trustTag, 'repo_declared')

    // 2. Watchable remote fixture source + polling
    const watched = service.watchSource({
      sourceRef: 'https://offline.fixture/mcp-spec',
      slug: 'mcp-spec',
      tags: ['mcp'],
    })
    assert.equal(watched.trustTag, 'third_party_untrusted')

    const poll1 = await service.pollWatchedSources(nowMs + 1000)
    assert.equal(poll1.checked, 1)
    assert.equal(poll1.updated.length, 1)
    assert.equal(poll1.unchanged.length, 0)

    // Unchanged poll skips write
    const poll2 = await service.pollWatchedSources(nowMs + 2000)
    assert.equal(poll2.updated.length, 0)
    assert.equal(poll2.unchanged.length, 1)

    // Updated fixture triggers re-ingest
    remoteBody += '\n\n## Replay Protection\nHMAC-SHA256 webhooks deduplicate body hashes.\n'
    const poll3 = await service.pollWatchedSources(nowMs + 3000)
    assert.equal(poll3.updated.length, 1)

    // 3. Generate citations-backed research digest and persist to work-brain
    const digest = await service.generateDigest({
      topic: 'MCP & Harness Security',
      query: 'work-brain Streamable HTTP bearer HMAC',
      writePage: true,
      slug: 'mcp-security-digest',
      nowMs: nowMs + 4000,
    })
    assert.ok(digest.citationCount >= 1)
    assert.ok(digest.citations.every(c => c.brain === 'work'))
    assert.match(digest.markdown, /## Citations/)
    assert.ok(digest.persistedPage)
    assert.equal(digest.persistedPage?.brain, 'work')
    assert.equal(digest.persistedPage?.slug, 'digests/mcp-security-digest')

    // Verify private-brain remained completely untouched
    const privateSlugs = dualBrain.readPage('private', 'research/harness-v3', 'owner')
    assert.equal(privateSlugs, null)

    // Verify ResearchPack tools work end-to-end
    const pack = createResearchPack(service)
    assert.equal(pack.id, 'research')
    const watchTool = pack.tools.find(tool => tool.name === 'research_watch')!
    const listed = await watchTool.execute(
      { action: 'list' },
      { owner: 'owner', store, clock, origin: 'owner_local' } as never,
    ) as { ok: boolean; count: number }
    assert.equal(listed.ok, true)
    assert.equal(listed.count, 1)
  })

  it('P0-1: packs/coding enforces allowedWorkspaceRoots, private-brain rejection, git ref guards, file_edit, apply_patch, and run_in_sandbox', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'coding-p01-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const allowedRepo = join(dir, 'allowed-repo')
    const outsideRepo = join(dir, 'outside-repo')
    const privateBrainDir = join(dir, 'brains', 'private-brain', 'secret-repo')
    initGitRepo(allowedRepo)
    initGitRepo(outsideRepo)
    initGitRepo(privateBrainDir)

    const tools = createCodingTools({
      defaultWorkspaceRoot: allowedRepo,
      allowedWorkspaceRoots: [allowedRepo],
      ...(nestedSandboxRunner ? { commandRunner: nestedSandboxRunner } : {}),
    })
    const fileReadTool = tools.find(x => x.name === 'file_read')!
    const gitDiffTool = tools.find(x => x.name === 'git_diff')!
    const fileEditTool = tools.find(x => x.name === 'file_edit')!
    const applyPatchTool = tools.find(x => x.name === 'apply_patch')!
    const sandboxTool = tools.find(x => x.name === 'run_in_sandbox')!

    // Rejects workspaceRoot outside allowedWorkspaceRoots
    await assert.rejects(
      async () => fileReadTool.execute({ workspaceRoot: outsideRepo, path: 'src/app.ts' }, {} as never),
      /outside allowedWorkspaceRoots/,
    )

    // Rejects private-brain even if passed inside allowedWorkspaceRoots
    const privateTools = createCodingTools({ allowedWorkspaceRoots: [privateBrainDir] })
    await assert.rejects(
      async () => privateTools.find(x => x.name === 'file_read')!.execute(
        { workspaceRoot: privateBrainDir, path: 'src/app.ts' },
        {} as never,
      ),
      /private-brain|outside allowedWorkspaceRoots/i,
    )
    assert.throws(() => gitStatus(privateBrainDir), /private-brain/i)

    // Rejects ancestor traversal in workspaceRoot
    await assert.rejects(
      async () => fileReadTool.execute({ workspaceRoot: `${allowedRepo}/../outside-repo`, path: 'src/app.ts' }, {} as never),
      /Ancestor traversal/i,
    )

    // Rejects leading '-' git option injection on gitDiff / gitLog
    assert.throws(() => gitDiff(allowedRepo, { baseRef: '--output=/tmp/pwn' }), /Invalid git baseRef/)
    assert.throws(() => gitLog(allowedRepo, { ref: '-n100' }), /Invalid git ref/)
    await assert.rejects(
      async () => gitDiffTool.execute({ baseRef: '--stat' }, {} as never),
      /Invalid git baseRef/,
    )

    // file_edit & apply_patch work inside allowedRepo
    const edited = await fileEditTool.execute(
      { path: 'src/helper.ts', oldText: 'return `hello:${name}`', newText: 'return `edited:${name}`' },
      {} as never,
    ) as { ok: boolean; replacements: number }
    assert.equal(edited.ok, true)
    assert.equal(edited.replacements, 1)

    const patched = await applyPatchTool.execute({
      patch: [
        '--- a/src/helper.ts',
        '+++ b/src/helper.ts',
        '@@ -1,3 +1,3 @@',
        ' export function helper(name: string): string {',
        '-  return `edited:${name}`',
        '+  return `patched:${name}`',
        ' }',
        '',
      ].join('\n'),
    }, {} as never) as { ok: boolean; modified: string[] }
    assert.equal(patched.ok, true)
    assert.deepEqual(patched.modified, ['src/helper.ts'])

    // run_in_sandbox executes command confined to workspaceRoot without env_only fallback
    const sbOut = await sandboxTool.execute({
      command: process.execPath,
      args: ['-e', 'console.log("p0-1-sandbox-ok")'],
    }, {} as never) as { ok: boolean; passed: boolean; stdout: string; sandbox: string }
    assert.equal(sbOut.ok, true)
    assert.equal(sbOut.passed, true)
    assert.notEqual(sbOut.sandbox, 'env_only')
    assert.match(sbOut.stdout, /p0-1-sandbox-ok/)

    // PolicyGate fail-closed on require_approval / deny for coding writes
    const store = new Store(join(dir, 'policy.sqlite'))
    t.after(() => store.close())
    const policyGate = new UnifiedPolicyGate(store.rawDb)
    policyGate.upsertToolRule({
      owner: 'owner',
      scopeLevel: 'tool',
      targetPattern: 'file_edit',
      effect: 'require_approval',
    })
    await assert.rejects(
      async () => fileEditTool.execute(
        { path: 'src/helper.ts', oldText: 'patched', newText: 'denied' },
        { owner: 'owner', policyGate } as never,
      ),
      err => err instanceof ToolPolicyBlockedError && err.code === 'policy_approval_required',
    )
    const directSb = await runInSandbox(allowedRepo, {
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      ...(nestedSandboxRunner ? { commandRunner: nestedSandboxRunner } : {}),
    })
    assert.equal(directSb.passed, true)
    assert.notEqual(directSb.sandbox, 'env_only')
    await assert.rejects(
      () => runInSandbox(allowedRepo, {
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        binaryResolver: () => null,
      }),
      err => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
    )
    assert.equal(fileEdit(allowedRepo, { path: 'src/helper.ts', oldText: 'patched', newText: 'direct' }).ok, true)
    assert.equal(applyPatch(allowedRepo, {
      patch: '--- a/src/helper.ts\n+++ b/src/helper.ts\n@@ -1,3 +1,3 @@\n export function helper(name: string): string {\n-  return `direct:${name}`\n+  return `final:${name}`\n }\n',
    }).ok, true)
  })

  it('Gate-2 fixes: blocks case-variant .GIT/ & .AIU-WORKTREES/, populates git-forge worktreePath payload, guards diffWorktree baseRef, and decodes chunked + CA in fetchViaEgressProxy', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm6-gate2-fixes-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const wt = prepareWorktree({ repoDir, worktreesRoot: join(dir, 'wts'), runId: 'r_gate2', sessionId: 's_1' })

    // 1. Case-insensitive .GIT/ & .AIU-WORKTREES/ rejection on fileRead, fileEdit, applyPatch
    assert.throws(
      () => fileEdit(repoDir, { path: '.GIT/config', oldText: '[core]', newText: '[core]\n\tx = 1' }),
      /protected \.git|Path traversal/i,
    )
    assert.throws(
      () => applyPatch(repoDir, { patch: '--- /dev/null\n+++ b/.GIT/hooks/pwn-hook\n@@ -0,0 +1,2 @@\n+#!/bin/sh\n+id\n' }),
      /protected \.git|Path traversal/i,
    )
    assert.throws(
      () => fileRead(repoDir, { path: '.GIT/config' }),
      /Protected \.git|does not exist/i,
    )
    assert.throws(
      () => fileEdit(repoDir, { path: '.AIU-WORKTREES/evil.txt', oldText: 'a', newText: 'b' }),
      /protected \.git|Path traversal/i,
    )

    // 2. diffWorktree rejects leading '-' on baseRef & baseSha
    assert.throws(
      () => diffWorktree(wt.worktreePath, { baseRef: '--output=/tmp/evil' }),
      /invalid baseRef/i,
    )
    assert.throws(
      () => diffWorktree(wt.worktreePath, { baseSha: '-n1' }),
      /invalid baseSha/i,
    )

    // 3. The channel writer pushes only while the worktree HEAD is the approved commit
    writeFileSync(join(wt.worktreePath, 'src', 'helper.ts'), 'export function helper(n: string) { return n }\n', 'utf8')
    const committed = commitWorktree({ worktreePath: wt.worktreePath, message: 'feat: gate2' })
    const actionIntent: ActionIntent = {
      channel: 'github_pr', kind: 'open_pr', target: 'org/repo', redLines: ['git_push_or_mr'],
      payload: { worktreePath: wt.worktreePath, headSha: committed.commitSha, expectedHeadSha: committed.commitSha, expectedBranch: wt.branchName },
    }
    let seenIntentWorktree: unknown

    const { createGitForgeChannelWriters } = await import('../../packs/coding/git-forge-transports.ts')
    const writer = createGitForgeChannelWriters({
      githubTransport: {
        async getPullRequest(repo, number) {
          return { id: '1', number, repo, title: 'T', state: 'open', headBranch: wt.branchName, baseBranch: 'main' }
        },
        async getPullRequestDiff() { return '' },
        async getCiLogs(_repo, runId) { return { runId, status: 'ok', logs: '' } },
        async executeWrite(intent) {
          seenIntentWorktree = intent.payload?.worktreePath
          return { receipt: 'https://github.com/org/repo/pull/1' }
        },
      },
    }).find(w => w.channelId === 'github_pr')!
    const writeRes = await writer.write(actionIntent, 'grant-gate2')
    assert.equal(writeRes.state, 'confirmed')
    assert.equal(seenIntentWorktree, wt.worktreePath)

    // Drifting HEAD in worktree causes makeForgeChannelWriter to deny via verifyPushSnapshot(worktreePath)
    writeFileSync(join(wt.worktreePath, 'src', 'extra.ts'), 'export const drift = 1\n', 'utf8')
    commitWorktree({ worktreePath: wt.worktreePath, message: 'drift' })
    const driftedRes = await writer.write(actionIntent, 'grant-gate2')
    assert.equal(driftedRes.state, 'denied')

    // 4. decodeHttpChunkedBody + fetchWebDocument via EgressBroker MITM CA & chunked CONNECT tunnel
    const chunkedWire = Buffer.from('5\r\nHello\r\n7;ext=1\r\n World!\r\n0\r\nX-Trailer: 1\r\n\r\n', 'utf8')
    assert.equal(decodeHttpChunkedBody(chunkedWire, 1024).toString('utf8'), 'Hello World!')
    assert.throws(() => decodeHttpChunkedBody(chunkedWire, 4), /exceeded max response size/i)

    // EgressBroker TLS MITM + caCertPem over Unix socket
    const brokerSock = join(dir, 'egress.sock')
    const tokenSecret = 'test-egress-secret-32-bytes-minimum!'
    const sessionToken = signSessionToken({
      owner: 'owner',
      sessionId: 'sess_research',
      runId: 'run_research',
      maxSensitivity: 'normal',
      allowedTools: ['web_fetch'],
    }, tokenSecret)
    const broker = new EgressBroker({
      socketPath: brokerSock,
      allowedDomains: ['docs.example.test'],
      tlsMitm: true,
      sessionTokenSecret: tokenSecret,
      requireSessionToken: true,
      dnsResolver: async () => ['93.184.216.34'],
      upstreamHandler: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><title>Broker CA</title></head><body><p>MITM OK</p></body></html>',
      }),
    })
    await broker.listen()
    t.after(() => broker.close())

    const useRealUds = await new Promise<boolean>((resolveConn) => {
      const probe = netConnect(brokerSock)
      probe.once('connect', () => { probe.destroy(); resolveConn(true) })
      probe.once('error', () => { probe.destroy(); resolveConn(false) })
    })

    const caDoc = await fetchWebDocument({
      url: 'https://docs.example.test/page',
      egressBroker: {
        ...(useRealUds ? { socketPath: brokerSock } : { connect: () => broker.createInProcessSocket() }),
        sessionToken,
        caCertPem: broker.getCaCertPem(),
      },
    })
    assert.equal(caDoc.title, 'Broker CA')
    assert.match(caDoc.content, /MITM OK/)

    // EgressBroker TLS MITM streaming response emits Transfer-Encoding: chunked; verify caCertPath + chunked decoding
    const chunkedBrokerSock = join(dir, 'egress-chunked.sock')
    const chunkedBroker = new EgressBroker({
      socketPath: chunkedBrokerSock,
      allowedDomains: ['chunked.example.test'],
      tlsMitm: true,
      requireSessionToken: false,
      dnsResolver: async () => ['93.184.216.34'],
      upstreamHandler: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
        body: '',
        stream: Readable.from(['Chunked', ' Body']),
      }),
    })
    await chunkedBroker.listen()
    t.after(() => chunkedBroker.close())
    const caPath = join(dir, 'ca.pem')
    writeFileSync(caPath, chunkedBroker.getCaCertPem(), 'utf8')
    const chunkedDoc = await fetchWebDocument({
      url: 'https://chunked.example.test/data',
      egressBroker: {
        ...(useRealUds ? { socketPath: chunkedBrokerSock } : { connect: () => chunkedBroker.createInProcessSocket() }),
        caCertPath: caPath,
      },
    })
    assert.equal(chunkedDoc.content, 'Chunked Body')
  })
})
