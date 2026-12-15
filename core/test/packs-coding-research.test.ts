import { MemoryRouter } from '../knowledge/memory-router.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import {
  applyPatch,
  CodebaseForgeProvider,
  codingPack,
  commitWorktree,
  createCodingPack,
  createCodingTools,
  createDefaultCodebaseCliTransport,
  diffWorktree,
  fileEdit,
  fileRead,
  gcOrphanWorktrees,
  GitHubForgeProvider,
  gitDiff,
  gitLog,
  gitStatus,
  prepareWorktree,
  repoMap,
  repoSearch,
  runInSandbox,
  verifyPushSnapshot,
} from '../../packs/coding/index.ts'
import { createFeishuPack, feishuPack } from '../../packs/feishu/index.ts'
import { createGitHubPack } from '../../packs/github/index.ts'
import {
  createResearchPack,
  createResearchTools,
  decodeHttpChunkedBody,
  fetchWebDocument,
  researchPack,
  ResearchPackService,
  runWatchDiffRoutine,
} from '../../packs/research/index.ts'
import { ScenarioPackRegistry } from '../../packs/types.ts'
import { createVoicePack, extractVoiceOpenLoopsAsync, VoicePackService } from '../../packs/voice/index.ts'
import { VirtualClock } from '../clock.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { bindingOf, ensurePolicyAndChannelsSchema, OutboundError } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import type { SyncSandboxCommandRunner } from '../../packs/coding/git-forge.ts'
import type { SandboxCommandRunner } from '../runtime/sandbox.ts'
import { EgressBroker } from '../security/egress-broker.ts'
import { signSessionToken } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { ToolPolicyBlockedError, UnifiedToolPlane } from '../tools/registry.ts'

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

const nestedSyncSandboxRunner: SyncSandboxCommandRunner | undefined = NESTED_SEATBELT
  ? (cmd, args, opts) => {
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
    const baseSha = initGitRepo(repoDir)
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

    // 2. Prepare valid isolated worktrees for run1/s1 and run1/orphan
    const wt1 = prepareWorktree({
      repoDir,
      worktreesRoot,
      runId: 'run1',
      sessionId: 's1',
    })
    assert.equal(wt1.usedGitWorktree, true)
    assert.equal(wt1.baseSha, baseSha)
    assert.ok(existsSync(join(wt1.worktreePath, '.git')))

    const wtOrphan = prepareWorktree({
      repoDir,
      worktreesRoot,
      runId: 'run1',
      sessionId: 'orphan',
    })
    assert.ok(existsSync(wtOrphan.worktreePath))

    // 3. Edit file inside wt1 and test code tools + diffWorktree + commitWorktree
    writeFileSync(
      join(wt1.worktreePath, 'src', 'helper.ts'),
      [
        'export function helper(name: string): string {',
        '  return `hi:${name.trim()}`',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    const searchRes = repoSearch(wt1.worktreePath, { query: 'name.trim()' })
    assert.equal(searchRes.count, 1)
    assert.equal(searchRes.matches[0]?.path, 'src/helper.ts')

    const readRes = fileRead(wt1.worktreePath, { path: 'src/helper.ts', startLine: 1, endLine: 3 })
    assert.equal(readRes.totalLines, 4)
    assert.match(readRes.content, /2:   return `hi:\$\{name\.trim\(\)\}`/)
    assert.throws(() => fileRead(wt1.worktreePath, { path: '../../etc/passwd' }), /Path traversal/)

    const stRes = gitStatus(wt1.worktreePath)
    assert.equal(stRes.clean, false)
    assert.equal(stRes.entries[0]?.path, 'src/helper.ts')

    const diffRes = gitDiff(wt1.worktreePath)
    assert.match(diffRes.diff, /name\.trim\(\)/)

    const mapRes = repoMap(wt1.worktreePath)
    const appEntry = mapRes.files.find(f => f.path === 'src/app.ts')
    assert.ok(appEntry?.symbols.includes('runApp'))
    assert.ok(appEntry?.imports.includes('./helper.ts'))

    const wtDiff = diffWorktree(wt1.worktreePath, { baseSha })
    assert.equal(wtDiff.files.length, 1)
    assert.equal(wtDiff.files[0]?.path, 'src/helper.ts')

    const committed = commitWorktree({
      worktreePath: wt1.worktreePath,
      message: 'feat: trim name in helper',
    })
    assert.notEqual(committed.commitSha, baseSha)
    assert.deepEqual(committed.changedFiles, ['src/helper.ts'])

    const logRes = gitLog(wt1.worktreePath, { limit: 2 })
    assert.equal(logRes.commits[0]?.subject, 'feat: trim name in helper')

    // Coding pack McpShapeTools work cleanly
    const customCodingPack = createCodingPack(wt1.worktreePath)
    const repoMapTool = customCodingPack.tools.find(tool => tool.name === 'repo_map')!
    const toolMapOut = await repoMapTool.execute({}, {} as never) as { files: unknown[] }
    assert.ok(toolMapOut.files.length >= 2)

    // 4. GC orphan worktrees + stale branches while keeping wt1 intact
    const gcRes = gcOrphanWorktrees({
      repoDir,
      worktreesRoot,
      activeWorktreePaths: [wt1.worktreePath],
      branchPrefix: 'coding/',
    })
    assert.equal(gcRes.pruned, true)
    assert.ok(gcRes.removedWorktrees.some(p => p.endsWith('/orphan')))
    assert.ok(gcRes.removedBranches.includes(wtOrphan.branchName))
    assert.equal(existsSync(wtOrphan.worktreePath), false)
    assert.equal(existsSync(wt1.worktreePath), true)

    // 5. GitHubForgeProvider & CodebaseForgeProvider: R3 gate + HEAD drift rejection
    const store = new Store(join(dir, 'forge.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T12:00:00.000Z')
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      connector: {
        async write() { return { state: 'unsupported' } },
        async reconcile() { return { state: 'unknown' } },
      },
    })

    let forgeWriteCalls = 0
    const ghProvider = new GitHubForgeProvider({
      async getPullRequest(repo, number) {
        return {
          id: 'pr_42',
          number,
          repo,
          title: 'Fix helper',
          state: 'open',
          headBranch: wt1.branchName,
          baseBranch: 'main',
          headSha: committed.commitSha,
        }
      },
      async getPullRequestDiff() { return wtDiff.unifiedDiff },
      async getCiLogs(_repo, runId) { return { runId, status: 'completed', conclusion: 'success', logs: 'all tests passed' } },
      async executeWrite(intent) {
        forgeWriteCalls += 1
        return { receipt: `receipt:${intent.kind}:${forgeWriteCalls}` }
      },
    })

    const prInfo = await ghProvider.getPullRequest('org/repo', 42)
    assert.equal(prInfo.number, 42)
    const ciLogs = await ghProvider.getCiLogs('org/repo', 'ci_1')
    assert.equal(ciLogs.logs, 'all tests passed')

    if (NESTED_SEATBELT) {
      assert.throws(
        () => ghProvider.runSandboxTests({
          cwd: wt1.worktreePath,
          command: process.execPath,
          args: ['-e', 'console.log("should-not-run")'],
        }),
        err => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
      )
    }
    const testRun = ghProvider.runSandboxTests({
      cwd: wt1.worktreePath,
      command: process.execPath,
      args: ['-e', 'console.log("sandbox-ok")'],
      ...(nestedSyncSandboxRunner ? { commandRunner: nestedSyncSandboxRunner } : {}),
    })
    assert.equal(testRun.passed, true)
    assert.match(testRun.stdout, /sandbox-ok/)

    const prDraft = ghProvider.createPullRequestIntent({
      owner: 'owner',
      repo: 'org/repo',
      title: 'feat: trim name',
      body: 'Safe trim',
      headBranch: wt1.branchName,
      baseBranch: 'main',
      worktreePath: wt1.worktreePath,
      expectedHeadSha: committed.commitSha,
      gate,
    })
    assert.equal(prDraft.requiresApproval, true)
    assert.equal(prDraft.redLine, 'git_push_or_mr')
    assert.deepEqual(prDraft.actionIntent.redLines, ['git_push_or_mr'])
    assert.equal(prDraft.outboundIntent?.state, 'draft')
    assert.ok(prDraft.outboundIntent?.redLines.some(r => r.code === 'git_push_or_mr'))
    assert.equal(forgeWriteCalls, 0)

    // Unapproved write must fail-closed
    await assert.rejects(
      () => ghProvider.executeApprovedWrite({ draft: prDraft, approved: false }),
      err => err instanceof OutboundError && err.code === 'p1_manual_only',
    )

    // Approve draft in OutboundStore (must acknowledge R3 redline)
    const approvedIntent = store.outbound.markApproved(
      'owner',
      prDraft.outboundIntent!.idempotencyKey,
      bindingOf(prDraft.outboundIntent!),
      clock.now().getTime(),
      true,
    )
    prDraft.outboundIntent = approvedIntent

    // Approved write with matching HEAD succeeds
    const execOk = await ghProvider.executeApprovedWrite({ draft: prDraft, approved: true })
    assert.equal(execOk.ok, true)
    assert.equal(execOk.verification.currentHeadSha, committed.commitSha)
    assert.equal(forgeWriteCalls, 1)

    // Mutate worktree with a new commit -> HEAD drifts -> pre-send verification MUST reject!
    writeFileSync(join(wt1.worktreePath, 'src', 'extra.ts'), 'export const x = 1\n', 'utf8')
    const drifted = commitWorktree({ worktreePath: wt1.worktreePath, message: 'drift commit' })
    const verifyDrifted = verifyPushSnapshot({
      worktreePath: wt1.worktreePath,
      expectedHeadSha: committed.commitSha,
      expectedBranch: wt1.branchName,
    })
    assert.equal(verifyDrifted.ok, false)
    assert.equal(verifyDrifted.reason, 'head_sha_drifted')
    assert.equal(verifyDrifted.currentHeadSha, drifted.commitSha)

    await assert.rejects(
      () => ghProvider.executeApprovedWrite({ draft: prDraft, approved: true }),
      err => err instanceof OutboundError && err.code === 'stale_approval',
    )
    assert.equal(forgeWriteCalls, 1) // Never invoked after drift!

    // CodebaseForgeProvider also enforces R3
    const cbProvider = new CodebaseForgeProvider({
      async getPullRequest(repo, number) {
        return { id: 'mr_7', number, repo, title: 'MR', state: 'open', headBranch: wt1.branchName, baseBranch: 'main' }
      },
      async getPullRequestDiff() { return '' },
      async getCiLogs(_repo, runId) { return { runId, status: 'ok', logs: '' } },
    })
    const mrDraft = cbProvider.createMergeIntent({
      owner: 'owner',
      repo: 'byted/aiu',
      number: 7,
      worktreePath: wt1.worktreePath,
      expectedHeadSha: drifted.commitSha,
      expectedBranch: wt1.branchName,
    })
    assert.equal(mrDraft.actionIntent.channel, 'codebase_mr')
    assert.deepEqual(mrDraft.actionIntent.redLines, ['git_push_or_mr'])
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

  it('P0-11: createResearchTools lazily instantiates SQLite-backed ResearchPackService and handles HTML/RSS/PDF/watch_diff', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'research-p011-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T18:00:00.000Z')
    const nowMs = clock.now().getTime()
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())

    // Call createResearchTools() WITHOUT passing service -> must NOT throw service=undefined
    const tools = createResearchTools()
    const watchTool = tools.find(tool => tool.name === 'research_watch')!
    const webFetchTool = tools.find(tool => tool.name === 'web_fetch')!

    const added = await watchTool.execute(
      { action: 'add', sourceRef: 'https://example.com/feed.xml', slug: 'example-feed', title: 'Example Feed' },
      { owner: 'owner', store, dualBrain, clock } as never,
    ) as { ok: boolean; source: { id: string; slug: string } }
    assert.equal(added.ok, true)
    assert.equal(added.source.slug, 'research/example-feed')

    // Persisted into pack_kv_state / PackKVStore
    const kvEntry = store.packKv.get<{ id: string; slug: string }>('owner', 'research', `watch:${added.source.id}`)
    assert.equal(kvEntry?.value.slug, 'research/example-feed')
    const dbRow = store.rawDb
      .prepare('SELECT scope_key, value_json FROM pack_kv_state WHERE owner = ? AND pack_id = ? AND scope_key = ?')
      .get('owner', 'research', `watch:${added.source.id}`) as { scope_key: string; value_json: string } | undefined
    assert.equal(dbRow?.scope_key, `watch:${added.source.id}`)

    const listed = await watchTool.execute(
      { action: 'list' },
      { owner: 'owner', store, dualBrain, clock } as never,
    ) as { ok: boolean; count: number }
    assert.equal(listed.ok, true)
    assert.equal(listed.count, 1)

    // HTML -> Markdown, RSS -> Markdown, and PDF extraction via web_fetch + EgressBroker-style fetchImpl
    const htmlFetched = await webFetchTool.execute(
      { url: 'https://example.com/article.html', saveSlug: 'html-doc' },
      {
        owner: 'owner',
        store,
        dualBrain,
        clock,
        allowLoopbackForTest: true,
        fetchImpl: async () => new Response('<html><head><title>HTML Title</title></head><body><h1>Hello</h1><p>World</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      } as never,
    ) as { ok: boolean; title: string; content: string; page?: { slug: string } }
    assert.equal(htmlFetched.ok, true)
    assert.equal(htmlFetched.title, 'HTML Title')
    assert.match(htmlFetched.content, /# Hello/)
    assert.equal(htmlFetched.page?.slug, 'research/html-doc')

    const rssFetched = await webFetchTool.execute(
      { url: 'https://example.com/rss.xml' },
      {
        allowLoopbackForTest: true,
        fetchImpl: async () => new Response(
          '<?xml version="1.0"?><rss><channel><title>Feed</title><item><title>Item 1</title><link>https://example.com/1</link><description>Summary 1</description></item></channel></rss>',
          { status: 200, headers: { 'content-type': 'application/rss+xml' } },
        ),
      } as never,
    ) as { ok: boolean; content: string }
    assert.match(rssFetched.content, /## \[Item 1\]/)

    const pdfBytes = Buffer.from('%PDF-1.4\nBT (Hello PDF World) Tj ET\n%%EOF', 'latin1')
    const pdfFetched = await webFetchTool.execute(
      { url: 'https://example.com/paper.pdf' },
      {
        allowLoopbackForTest: true,
        fetchImpl: async () => new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        }),
      } as never,
    ) as { ok: boolean; content: string; contentType: string }
    assert.equal(pdfFetched.contentType, 'application/pdf')
    assert.match(pdfFetched.content, /Hello PDF World/)

    // SSRF guard rejects private IP
    await assert.rejects(
      async () => webFetchTool.execute({ url: 'http://169.254.169.254/latest/meta-data/' }, {} as never),
      /Blocked private/i,
    )

    // runWatchDiffRoutine reports changed=true on first fetch then changed=false on unchanged poll
    let feedRev = 'v1'
    const watchSvc = new ResearchPackService({
      memoryRouter: new MemoryRouter({ store, dualBrain }), dualBrain,
      store,
      nowMs: () => nowMs,
      fetcher: async () => ({ title: 'Feed', content: `Feed content ${feedRev}` }),
    })
    watchSvc.watchSource({ sourceRef: 'https://example.com/feed.xml', slug: 'example-feed' })
    const diff1 = await runWatchDiffRoutine(watchSvc, { nowMs: nowMs + 100 })
    assert.equal(diff1.changed, true)
    const diff2 = await runWatchDiffRoutine(watchSvc, { nowMs: nowMs + 200 })
    assert.equal(diff2.changed, false)
  })

  it('Gate-2 fixes: blocks case-variant .GIT/ & .AIU-WORKTREES/, populates git-forge worktreePath payload, guards diffWorktree baseRef, and decodes chunked + CA in fetchViaEgressProxy', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm6-gate2-fixes-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    const baseSha = initGitRepo(repoDir)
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

    // 3. BaseGitForgeProvider includes worktreePath & headSha in actionIntent.payload so ChannelWriter verifies HEAD drift
    writeFileSync(join(wt.worktreePath, 'src', 'helper.ts'), 'export function helper(n: string) { return n }\n', 'utf8')
    const committed = commitWorktree({ worktreePath: wt.worktreePath, message: 'feat: gate2' })
    let seenIntentWorktree: unknown
    const ghProvider = new GitHubForgeProvider({
      async getPullRequest(repo, number) {
        return { id: '1', number, repo, title: 'T', state: 'open', headBranch: wt.branchName, baseBranch: 'main', headSha: committed.commitSha }
      },
      async getPullRequestDiff() { return '' },
      async getCiLogs(_repo, runId) { return { runId, status: 'ok', logs: '' } },
      async executeWrite(intent) {
        seenIntentWorktree = intent.payload?.worktreePath
        return { receipt: 'ok' }
      },
    })
    const prDraft = ghProvider.createPullRequestIntent({
      owner: 'owner',
      repo: 'org/repo',
      title: 'feat: gate2',
      body: 'body',
      headBranch: wt.branchName,
      baseBranch: 'main',
      worktreePath: wt.worktreePath,
      expectedHeadSha: committed.commitSha,
    })
    assert.equal(prDraft.actionIntent.payload?.worktreePath, wt.worktreePath)
    assert.equal(prDraft.actionIntent.payload?.headSha, committed.commitSha)
    assert.notEqual(committed.commitSha, baseSha)

    const { createGitForgeChannelWriters } = await import('../../packs/coding/git-forge.ts')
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
    const writeRes = await writer.write(prDraft.actionIntent, 'grant-gate2')
    assert.equal(writeRes.state, 'confirmed')
    assert.equal(seenIntentWorktree, wt.worktreePath)

    // Drifting HEAD in worktree causes makeForgeChannelWriter to deny via verifyPushSnapshot(worktreePath)
    writeFileSync(join(wt.worktreePath, 'src', 'extra.ts'), 'export const drift = 1\n', 'utf8')
    commitWorktree({ worktreePath: wt.worktreePath, message: 'drift' })
    const driftedRes = await writer.write(prDraft.actionIntent, 'grant-gate2')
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

    // 5. createDefaultCodebaseCliTransport emits valid bytedcli 0.207.0 argv for checks log, mr create, and mr comment create
    const seenBytedArgs: Array<{ args: readonly string[]; cwd?: string }> = []
    const cbTransport = createDefaultCodebaseCliTransport({
      runByted(args, cwd) {
        seenBytedArgs.push({ args, cwd })
        return 'ok'
      },
    })
    await cbTransport.getCiLogs('byted/aiu', 'job_99')
    const cbProv = new CodebaseForgeProvider(cbTransport)
    const openMrDraft = cbProv.createPullRequestIntent({
      owner: 'owner',
      repo: 'byted/aiu',
      title: 'feat: fix cli',
      body: 'Use valid flags',
      headBranch: wt.branchName,
      baseBranch: 'main',
      worktreePath: wt.worktreePath,
      expectedHeadSha: driftedSha(wt.worktreePath),
    })
    await cbProv.executeApprovedWrite({ draft: openMrDraft, approved: true })
    const commentDraft = cbProv.createCommentIntent({
      owner: 'owner',
      repo: 'byted/aiu',
      number: 42,
      body: 'LGTM',
      worktreePath: wt.worktreePath,
      expectedHeadSha: driftedSha(wt.worktreePath),
      expectedBranch: wt.branchName,
    })
    await cbProv.executeApprovedWrite({ draft: commentDraft, approved: true })
    assert.deepEqual(seenBytedArgs[0]?.args, ['codebase', 'mr', 'checks', 'log', '-R', 'byted/aiu', 'job_99'])
    assert.deepEqual(seenBytedArgs[1]?.args, [
      'codebase', 'mr', 'create', '-R', 'byted/aiu',
      '--title', 'feat: fix cli', '--body', 'Use valid flags',
      '--head', wt.branchName, '--base', 'main',
    ])
    assert.equal(seenBytedArgs[1]?.cwd, wt.worktreePath)
    assert.deepEqual(seenBytedArgs[2]?.args, [
      'codebase', 'mr', 'comment', 'create', '42', '-R', 'byted/aiu', '--body', 'LGTM',
    ])
    assert.equal(seenBytedArgs[2]?.cwd, wt.worktreePath)
  })
})

function driftedSha(worktreePath: string): string {
  return isolatedGit(worktreePath, ['rev-parse', 'HEAD'])
}
